// ═══════════════════════════════════════════════════════════════════════
// export.rs — page "Deliver": audio and tables out of the project as new files
//
// Clips of labels or detections, whole recordings (converted) or recordings
// split into pieces; with filter, level, sample rate, names from a template,
// GUANO metadata and a table of everything written. Or only tables of the
// calls: Raven, Audacity, CSV. Originals are only read; files that exist
// already are never overwritten.
// ═══════════════════════════════════════════════════════════════════════

use aw_analysis::filter;
use aw_catalog::analysis::{self as store, Source};
use aw_catalog::{audio, query::Filter, Catalog};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::catalog::CatalogState;
use crate::jobs::Progress;

fn err(e: impl std::fmt::Display) -> String { e.to_string() }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum What {
    /// One file per call; `classes` empty = all.
    #[serde(rename_all = "camelCase")]
    Clips { source: Source, classes: Vec<String>, pad_s: f64 },
    /// Whole recordings, or pieces of `split_s` seconds (0 = whole).
    #[serde(rename_all = "camelCase")]
    Recordings { split_s: f64 },
    /// No audio: the calls as tables. `floor_hz`: which measurements (see aw_catalog::analysis::low_edge).
    #[serde(rename_all = "camelCase")]
    Tables { source: Source, classes: Vec<String>, table: Table, #[serde(default)] floor_hz: f64 },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Table {
    /// Raven selection table / Audacity label track, one per recording.
    Raven, Audacity,
    /// Everything in one CSV.
    Csv,
}

impl Table {
    fn ext(self) -> &'static str { match self { Table::Raven => ".Table.1.selections.txt", Table::Audacity => ".txt", Table::Csv => ".csv" } }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportJob {
    pub what: What,
    /// Folder to write into (chosen by the user).
    pub folder: String,
    /// Name without ".wav"; "/" makes folders. Fields: {species} {recording} {site} {date} {time} {start} {end} {score} {n}
    pub name: String,
    pub format: audio::SampleFormat,
    /// 0 = as recorded.
    pub sample_rate: u32,
    pub mono: bool,
    /// Band-pass (Hz); `band_of_call`: the call's own band instead.
    pub low_hz: Option<f64>, pub high_hz: Option<f64>, pub band_of_call: bool,
    /// Bring the loudest sample to this level (dBFS); None = as recorded.
    pub peak_db: Option<f64>,
    pub table: bool,
}

pub fn check(j: ExportJob) -> Result<(), String> {
    if j.name.trim().is_empty() { return Err("the file name is empty".into()); }
    let dir = Path::new(&j.folder);
    if !dir.is_absolute() || !dir.is_dir() { return Err(format!("not a folder: {}", j.folder)); }
    if j.sample_rate != 0 && !(4000..=768_000).contains(&j.sample_rate) { return Err("sample rate out of range".into()); }
    match &j.what {
        What::Recordings { split_s } if *split_s != 0.0 && *split_s < 1.0 => Err("pieces must be at least 1 s long".into()),
        What::Clips { pad_s, .. } if !(0.0..=600.0).contains(pad_s) => Err("room around the calls: 0 to 600 s".into()),
        _ => Ok(()),
    }
}

/// One file to write.
#[derive(Clone, Debug)]
struct Item { t0: f64, t1: f64, call: Option<store::Call>, n: usize }

/// What names and metadata say about a recording.
#[derive(Clone, Debug, Default)]
struct Rec { stem: String, site: Option<String>, start_ms: Option<i64>, offset_min: i64, lat: Option<f64>, lon: Option<f64>, device: Option<String> }

fn rec(c: &Catalog, id: i64) -> Result<Rec, String> {
    c.conn.query_row("SELECT (SELECT rel_path FROM asset a WHERE a.id = r.asset_id), s.name, r.start_ms, COALESCE(r.local_offset_min, 0),
            COALESCE(r.lat, s.lat), COALESCE(r.lon, s.lon), (SELECT name FROM device d WHERE d.id = r.device_id)
            FROM recording r LEFT JOIN site s ON s.id = r.site_id WHERE r.id = ?1", [id], |r| Ok(Rec {
        stem: r.get::<_, Option<String>>(0)?.map_or(format!("recording-{id}"), |p| Path::new(&p.replace('\\', "/")).file_stem().map_or(p.clone(), |s| s.to_string_lossy().into_owned())),
        site: r.get(1)?, start_ms: r.get(2)?, offset_min: r.get(3)?, lat: r.get(4)?, lon: r.get(5)?, device: r.get(6)?,
    })).map_err(err)
}

/// Text usable as a file or folder name on every system.
fn safe(s: &str) -> String {
    let t: String = s.trim().chars().map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { '_' } else { c }).collect();
    let t = t.trim_matches(|c| c == '.' || c == ' ').to_string();
    if t.is_empty() { "_".into() } else { t.chars().take(120).collect() }
}

fn wall(r: &Rec, t: f64) -> Option<(String, String)> {
    let ms = r.start_ms? + r.offset_min * 60_000 + (t * 1000.0) as i64;
    let days = ms.div_euclid(86_400_000);
    let s = ms.rem_euclid(86_400_000) / 1000;
    let (y, m, d) = civil(days);
    Some((format!("{y:04}{m:02}{d:02}"), format!("{:02}{:02}{:02}", s / 3600, s / 60 % 60, s % 60)))
}

/// Days since 1970 → year, month, day (H. Hinnant).
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// Relative path (without extension) of an item from the name template.
fn file_name(template: &str, r: &Rec, it: &Item) -> String {
    let (date, time) = wall(r, it.t0).unwrap_or(("no-date".into(), "no-time".into()));
    let value = |k: &str| -> Option<String> {
        Some(match k {
            "species" => it.call.as_ref().map_or("recording".into(), |c| c.class.clone()),
            "recording" => r.stem.clone(),
            "site" => r.site.clone().unwrap_or("no-site".into()),
            "date" => date.clone(),
            "time" => time.clone(),
            "start" => format!("{:07.2}", it.t0),
            "end" => format!("{:07.2}", it.t1),
            "score" => it.call.as_ref().and_then(|c| c.score).map_or("label".into(), |s| format!("{s:.2}")),
            "n" => format!("{:04}", it.n),
            _ => return None,
        })
    };
    let parts: Vec<String> = template.replace('\\', "/").split('/').filter(|p| !p.trim().is_empty()).map(|part| {
        let mut out = String::new();
        let mut rest = part;
        while let Some(a) = rest.find('{') {
            out += &rest[..a];
            let Some(len) = rest[a..].find('}') else { break };
            match value(&rest[a + 1..a + len]) { Some(v) => out += &v, None => out += &rest[a..a + len + 1] }
            rest = &rest[a + len + 1..];
        }
        safe(&(out + rest))
    }).collect();
    if parts.is_empty() { "_".into() } else { parts.join("/") }
}

/// Pieces of a recording; a rest under a tenth of a piece stays with the last one.
fn pieces(total: f64, split_s: f64) -> usize {
    let n = (total / split_s).ceil().max(1.0) as usize;
    if n > 1 && total - (n - 1) as f64 * split_s < split_s * 0.1 { n - 1 } else { n }
}

/// Piece `k` of `n`; the last one goes to the end, whatever the file says about its length.
fn piece(k: usize, n: usize, split_s: f64) -> Item { Item { t0: k as f64 * split_s, t1: if k + 1 == n { f64::INFINITY } else { (k + 1) as f64 * split_s }, call: None, n: k + 1 } }

/// Name of piece `it` of `n`: numbered when the template gives all of them the same.
fn piece_name(template: &str, r: &Rec, it: &Item, n: usize) -> String {
    let same = n > 1 && !["{start}", "{time}", "{n}", "{end}"].iter().any(|k| template.contains(k));
    file_name(template, r, it) + &if same { format!("_{:04}", it.n) } else { String::new() }
}

/// Files to write, by recording.
fn items(c: &Catalog, what: &What, ids: &[i64]) -> Result<HashMap<i64, Vec<Item>>, String> {
    let mut out: HashMap<i64, Vec<Item>> = HashMap::new();
    match what {
        What::Clips { source, classes, .. } | What::Tables { source, classes, .. } => {
            let want: HashSet<i64> = ids.iter().copied().collect();
            let keep: HashSet<&str> = classes.iter().map(|s| s.as_str()).collect();
            let floor = if let What::Tables { floor_hz, .. } = what { *floor_hz } else { 0.0 };
            let calls = store::calls(c, &Filter::default(), source, crate::analysis::MEASURE_V, floor, usize::MAX >> 1).map_err(err)?.0;
            for (i, call) in calls.into_iter().filter(|k| want.contains(&k.recording_id) && (keep.is_empty() || keep.contains(k.class.as_str()))).enumerate() {
                out.entry(call.recording_id).or_default().push(Item { t0: call.t0, t1: call.t1, n: i + 1, call: Some(call) });
            }
        }
        // pieces are cut when the length is known; None of them here yet
        What::Recordings { .. } => for (i, &id) in ids.iter().enumerate() { out.insert(id, vec![Item { t0: 0.0, t1: f64::INFINITY, call: None, n: i + 1 }]); },
    }
    Ok(out)
}

struct Row { file: String, recording: String, class: String, score: Option<f64>, t0: f64, t1: f64, f0: Option<f64>, f1: Option<f64>, clip_start: f64, seconds: f64, rate: u32, site: String, date: String, time: String }

/// Names already given in this task, compared without case (Windows, macOS).
#[derive(Default)]
struct Names(Mutex<HashSet<String>>);

impl Names {
    /// Free path for `rel`: "-2", "-3" … when taken in this task or on disk.
    fn free(&self, dir: &Path, rel: &str, ext: &str) -> PathBuf {
        let mut used = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for i in 1.. {
            let name = if i == 1 { format!("{rel}{ext}") } else { format!("{rel}-{i}{ext}") };
            if !dir.join(&name).exists() && used.insert(name.to_lowercase()) { return dir.join(name); }
        }
        unreachable!()
    }
}

fn guano(r: &Rec, it: &Item, from: f64, rate: u32, seconds: f64) -> String {
    let mut g = format!("GUANO|Version: 1.0\nMake: SignaVis Lite\nSamplerate: {rate}\nLength: {seconds:.3}\nOriginal Filename: {}\nNote: from {from:.3} s of the original\n", r.stem);
    if let Some(ms) = r.start_ms {
        let local = ms + r.offset_min * 60_000 + (from * 1000.0) as i64;
        let (y, m, d) = civil(local.div_euclid(86_400_000));
        let t = local.rem_euclid(86_400_000);
        let o = r.offset_min.abs();
        g += &format!("Timestamp: {y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}{}{:02}:{:02}\n", t / 3_600_000, t / 60_000 % 60, t / 1000 % 60, t % 1000,
            if r.offset_min < 0 { '-' } else { '+' }, o / 60, o % 60);
    }
    if let (Some(a), Some(b)) = (r.lat, r.lon) { g += &format!("Loc Position: {a:.6} {b:.6}\n"); }
    if let Some(s) = &r.site { g += &format!("Site Name: {}\n", s.replace('\n', " ")); }
    if let Some(d) = &r.device { g += &format!("Serial: {}\n", d.replace('\n', " ")); }
    if let Some(c) = &it.call {
        let class = c.class.replace('\n', " ");
        // a label was given by a person, a detection by a model
        g += &format!("{}: {class}\n", if c.score.is_some() { "Species Auto ID" } else { "Species Manual ID" });
    }
    g
}

/// Filtered and resampled blocks of a passage of any length; 2 s around each block keep the seams out of hearing
/// and measuring. Returns the sample rate of the blocks.
fn blocks(path: &Path, t0: f64, t1: f64, j: &ExportJob, cancel: &AtomicBool, mut f: impl FnMut(&[Vec<f32>], u32) -> Result<(), String>) -> Result<(), String> {
    const BLOCK_S: usize = 30;
    const ROOM_S: usize = 2;
    // whole seconds: they are whole samples before and after resampling
    let lead = (t0.floor() as usize).min(ROOM_S);
    let mut src = audio::Stream::open(path, t0 - lead as f64, t1 + ROOM_S as f64).map_err(err)?;
    let sr = src.rate() as usize;
    let rate = if j.sample_rate == 0 { sr } else { j.sample_rate as usize };
    // both ends rounded as the stream does: what ends one piece begins the next
    let mut left = if t1.is_finite() { ((t1 * sr as f64).round() - (t0 * sr as f64).round()).max(0.0) as usize } else { usize::MAX };
    let (mut buf, mut skip) = (Vec::<Vec<f32>>::new(), lead * sr);
    while left > 0 {
        if cancel.load(Ordering::SeqCst) { return Err("cancelled".into()); }
        let have = buf.first().map_or(0, |c| c.len());
        let want = skip + (BLOCK_S + ROOM_S) * sr;
        let more = src.next(want - have).map_err(err)?;
        let more = if j.mono && more.len() > 1 { vec![audio::mono(more)] } else { more };
        if buf.is_empty() { buf = more; } else { for (b, m) in buf.iter_mut().zip(more) { b.extend(m); } }
        let have = buf.first().map_or(0, |c| c.len());
        let n = if have < want { have.saturating_sub(skip) } else { BLOCK_S * sr }.min(left);
        if n == 0 { break; }
        let out: Vec<Vec<f32>> = buf.iter().map(|c| {
            let mut c = c.clone();
            filter::band_pass(&mut c, sr as u32, j.low_hz, j.high_hz);
            let c = if rate == sr { c } else { filter::resample(&c, sr as u32, rate as u32) };
            let a = skip / sr * rate;
            let z = a + (n as f64 * rate as f64 / sr as f64).round() as usize;
            c[a.min(c.len())..z.min(c.len())].to_vec()
        }).collect();
        f(&out, rate as u32)?;
        left -= n;
        if have < want { break; }
        for c in buf.iter_mut() { c.drain(..skip + n - ROOM_S * sr); }
        skip = ROOM_S * sr;
    }
    Ok(())
}

/// A file being written: under a name of its own in the folder until it is complete.
fn part(dir: &Path) -> PathBuf {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    dir.join(format!(".signavis-{}-{}.part", std::process::id(), N.fetch_add(1, Ordering::SeqCst)))
}

/// A recording, or a piece of it, as a file without its name yet. None: no audio there.
fn convert(path: &Path, it: &Item, j: &ExportJob, dir: &Path, cancel: &AtomicBool) -> Result<Option<audio::WavWriter>, String> {
    let mut peak = 0.0f32;
    if j.peak_db.is_some() { blocks(path, it.t0, it.t1, j, cancel, |b, _| { peak = b.iter().flatten().fold(peak, |m, v| m.max(v.abs())); Ok(()) })?; }
    let gain = j.peak_db.map_or(1.0, |db| filter::peak_gain(&[vec![peak]], db));
    let seconds = audio::duration(path).map_err(err)?.unwrap_or(0.0).min(it.t1) - it.t0;
    let mut w: Option<audio::WavWriter> = None;
    blocks(path, it.t0, it.t1, j, cancel, |b, rate| {
        if w.is_none() {
            // better now than after 4 GB
            if seconds * (rate as usize * b.len() * j.format.bytes()) as f64 > audio::MAX_WAV_BYTES as f64 { return Err(audio::too_long().to_string()); }
            w = Some(audio::WavWriter::create(&part(dir), b.len(), rate, j.format).map_err(err)?);
        }
        let Some(w) = w.as_mut() else { return Ok(()) };
        if gain == 1.0 { w.write(b) } else { w.write(&b.iter().map(|c| c.iter().map(|v| v * gain).collect()).collect::<Vec<Vec<f32>>>()) }.map_err(err)
    })?;
    Ok(w)
}

/// A call with the sound around it, in one go.
fn clip(path: &Path, it: &Item, c: &store::Call, pad: f64, j: &ExportJob, dir: &Path) -> Result<Option<audio::WavWriter>, String> {
    let from = (it.t0 - pad).max(0.0);
    // the filter needs a little run-up; it is cut off again
    let lead = from.min(0.25);
    let (mut ch, sr) = audio::read(path, from - lead, it.t1 + pad + 0.25).map_err(err)?;
    if ch.first().is_none_or(|c| c.is_empty()) { return Ok(None); }
    if j.mono { ch = vec![audio::mono(ch)]; }
    let (lo, hi) = if j.band_of_call { (c.f0.or(j.low_hz), c.f1.or(j.high_hz)) } else { (j.low_hz, j.high_hz) };
    let skip = (lead * sr as f64).round() as usize;
    let keep = ((it.t1 + pad - from) * sr as f64).round() as usize;
    for c in ch.iter_mut() {
        filter::band_pass(c, sr, lo, hi);
        c.drain(..skip.min(c.len()));
        c.truncate(keep);
    }
    let rate = if j.sample_rate == 0 { sr } else { j.sample_rate };
    if rate != sr { for c in ch.iter_mut() { *c = filter::resample(c, sr, rate); } }
    for c in ch.iter_mut() { filter::fade(c, rate, 0.005); }
    if let Some(db) = j.peak_db { let g = filter::peak_gain(&ch, db); for v in ch.iter_mut().flatten() { *v *= g; } }
    let mut w = audio::WavWriter::create(&part(dir), ch.len(), rate, j.format).map_err(err)?;
    w.write(&ch).map_err(err)?;
    Ok(Some(w))
}

pub(crate) fn run(j: ExportJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    check(j.clone())?;
    let dir = PathBuf::from(&j.folder);
    let (by_rec, recs) = {
        let c = cat.lock().map_err(err)?;
        let by_rec = items(&c, &j.what, ids)?;
        let recs = by_rec.keys().map(|&id| Ok((id, rec(&c, id)?))).collect::<Result<HashMap<i64, Rec>, String>>()?;
        (by_rec, recs)
    };
    let todo: Vec<i64> = ids.iter().copied().filter(|i| by_rec.contains_key(i)).collect();
    p.skip(ids.len() - todo.len());
    let names = Names::default();
    if let What::Tables { table, .. } = &j.what { return tables(&j, *table, cat, &todo, &by_rec, &recs, &names, p); }
    let mut rows: Vec<Row> = Vec::new();
    // files that could not be written, by recording; the others of the recording are written all the same
    let mut failed: Vec<(i64, String)> = Vec::new();
    let finished = crate::analysis::each_of(cat, &todo, p, true, |id, path, cancel| {
        let r = &recs[&id];
        let mut list = by_rec[&id].clone();
        let mut pad = 0.0;
        match &j.what {
            What::Clips { pad_s, .. } => pad = *pad_s,
            What::Recordings { split_s } if *split_s > 0.0 => {
                let total = audio::duration(path).map_err(err)?.ok_or("length unknown")?;
                let n = pieces(total, *split_s);
                list = (0..n).map(|k| piece(k, n, *split_s)).collect();
            }
            _ => {}
        }
        let length = audio::duration(path).map_err(err)?.unwrap_or(f64::INFINITY);
        let (mut out, mut bad) = (Vec::new(), Vec::<String>::new());
        let count = list.len();
        for mut it in list {
            if cancel.load(Ordering::SeqCst) { break; }
            if it.t0 >= length { bad.push(format!("no audio at {:.2} s, the recording ends at {length:.2} s", it.t0)); continue; }
            let from = (it.t0 - pad).max(0.0);
            let written = match &it.call { Some(c) => clip(path, &it, c, pad, &j, &dir), None => convert(path, &it, &j, &dir, cancel) };
            let mut w = match written {
                Ok(Some(w)) if w.seconds() > 0.0 => w,
                Ok(_) => { bad.push(format!("no audio at {:.2} s", it.t0)); continue; }
                Err(_) if cancel.load(Ordering::SeqCst) => break,
                // a damaged file or a full disk says the same for every call: once is enough
                Err(e) => { if !bad.contains(&e) { bad.push(e); } continue; }
            };
            let seconds = w.seconds();
            if !it.t1.is_finite() { it.t1 = from + seconds; }
            let rel = if it.call.is_some() { file_name(&j.name, r, &it) } else { piece_name(&j.name, r, &it, count) };
            let target = match w.finish(Some(&guano(r, &it, from, w.rate(), seconds))).map_err(err).and_then(|_| publish(&mut w, &names, &dir, &rel)) {
                Ok(t) => t,
                Err(e) => { if !bad.contains(&e) { bad.push(e); } continue; }
            };
            let (date, time) = wall(r, it.t0).unwrap_or_default();
            out.push(Row { file: target.strip_prefix(&dir).unwrap_or(&target).to_string_lossy().replace('\\', "/"), recording: r.stem.clone(),
                class: it.call.as_ref().map(|c| c.class.clone()).unwrap_or_default(), score: it.call.as_ref().and_then(|c| c.score),
                t0: it.t0, t1: it.t1, f0: it.call.as_ref().and_then(|c| c.f0), f1: it.call.as_ref().and_then(|c| c.f1),
                clip_start: from, seconds, rate: w.rate(), site: r.site.clone().unwrap_or_default(), date, time });
        }
        Ok((out, bad))
    }, |_, id, (r, bad)| { let n = r.len(); rows.extend(r); failed.extend(bad.into_iter().map(|e| (id, e))); Ok(n) });
    for (id, e) in &failed { p.error(&*cat.lock().map_err(err)?, *id, e)?; }
    if j.table && !rows.is_empty() {
        rows.sort_by(|a, b| a.file.cmp(&b.file));
        write_table(&names, &dir, &rows)?;
    }
    finished
}

/// Give a finished file the first free name for `rel`. Another program may take a name in between: then the next one.
fn publish(w: &mut audio::WavWriter, names: &Names, dir: &Path, rel: &str) -> Result<PathBuf, String> {
    loop {
        let target = names.free(dir, rel, ".wav");
        let taken = target.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| w.publish(&target));
        match taken {
            Ok(()) => return Ok(target),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && target.is_file() => {}
            Err(e) => return Err(format!("{}: {e}", target.parent().unwrap_or(dir).display())),
        }
    }
}

/// Measured values in tables: key, Raven's column name, digits (as in src/domain/callMeasurements.ts).
const MEASURES: [(&str, &str, usize); 26] = [
    ("peakFreq", "Peak Freq (Hz)", 1), ("centerFreq", "Center Freq (Hz)", 1), ("freq5", "Freq 5% (Hz)", 1), ("freq95", "Freq 95% (Hz)", 1), ("bw90", "BW 90% (Hz)", 1),
    ("dur90", "Dur 90% (s)", 4), ("freq25", "Q1 Freq (Hz)", 1), ("freq75", "Q3 Freq (Hz)", 1), ("iqrBw", "IQR BW (Hz)", 1), ("peakTime", "Peak Time (s)", 4),
    ("centerTime", "Center Time (s)", 4), ("time5", "Time 5% (s)", 4), ("time95", "Time 95% (s)", 4), ("peakPowerDb", "Peak Power Density (dB FS)", 1),
    ("avgPowerDb", "Avg Power Density (dB FS)", 1), ("aggEntropy", "Agg Entropy (bits)", 3), ("avgEntropy", "Avg Entropy (bits)", 3), ("slope", "Peak Freq Slope (Hz/s)", 1),
    ("minFreq", "PFC Min Freq (Hz)", 1), ("maxFreq", "PFC Max Freq (Hz)", 1), ("startFreq", "PFC Start Freq (Hz)", 1), ("endFreq", "PFC End Freq (Hz)", 1),
    ("charFreq", "Char Freq (Hz)", 1), ("charSlope", "Char Slope (Hz/s)", 1), ("turns", "PFC Num Turns", 0), ("snrDb", "SNR (dB)", 1),
];

fn line(s: &str) -> String { s.replace(['\t', '\r', '\n'], " ").trim().to_string() }

/// "2024-05-01" and "06:01:01.250" by the clock of the recorder.
fn clock(r: &Rec, t: f64) -> Option<(String, String)> {
    let ms = r.start_ms? + r.offset_min * 60_000 + (t * 1000.0).round() as i64;
    let (y, m, d) = civil(ms.div_euclid(86_400_000));
    let k = ms.rem_euclid(86_400_000);
    Some((format!("{y:04}-{m:02}-{d:02}"), format!("{:02}:{:02}:{:02}.{:03}", k / 3_600_000, k / 60_000 % 60, k / 1000 % 60, k % 1000)))
}

/// The calls of one recording as table lines without header.
fn table_text(table: Table, r: &Rec, file: &str, path: &str, nyquist: Option<f64>, calls: &[&store::Call], fields: &[String], measured: bool) -> String {
    let mut out = String::new();
    for (i, c) in calls.iter().enumerate() {
        let class = line(&c.class);
        if table == Table::Audacity {
            out += &format!("{:.6}\t{:.6}\t{class}\n", c.t0, c.t1);
            if let (Some(a), Some(b)) = (c.f0, c.f1) { out += &format!("\\\t{a:.1}\t{b:.1}\n"); }
            continue;
        }
        let hz = |v: Option<f64>| v.map_or(String::new(), |v| format!("{v:.1}"));
        let score = c.score.map_or(String::new(), |s| format!("{s:.4}"));
        let (date, begin) = clock(r, c.t0).unwrap_or_default();
        let mut cells = if table == Table::Raven {
            vec![(i + 1).to_string(), "Spectrogram 1".into(), (c.channel.unwrap_or(0).max(0) + 1).to_string(), format!("{:.6}", c.t0), format!("{:.6}", c.t1), hz(c.f0.or(Some(0.0))), hz(c.f1.or(nyquist)),
                class, score, line(file), line(path), format!("{:.6}", c.t0), date, begin]
        } else {
            vec![csv(file), csv(r.site.as_deref().unwrap_or_default()), date, begin, csv(&c.class), score, format!("{:.4}", c.t0), format!("{:.4}", c.t1), hz(c.f0), hz(c.f1), csv(path)]
        };
        cells.extend(fields.iter().map(|k| {
            let v = c.tags.as_ref().and_then(|t| t.get(k)).map_or(String::new(), |v| v.as_str().map_or(v.to_string(), str::to_string));
            if table == Table::Raven { line(&v) } else { csv(&v) }
        }));
        if measured { cells.extend(MEASURES.iter().map(|(k, _, d)| c.values.as_ref().and_then(|v| v[*k].as_f64()).map_or(String::new(), |v| format!("{v:.d$}")))); }
        out += &cells.join(if table == Table::Raven { "\t" } else { "," });
        out.push('\n');
    }
    out
}

/// Titles of the labels' own fields; one that the table has already gets a number ("Sex 2").
fn field_titles(table: Table, fixed: &[&str], fields: &[String]) -> Vec<String> {
    let mut used: HashSet<String> = fixed.iter().copied().chain(MEASURES.iter().map(|m| m.1)).map(str::to_lowercase).collect();
    // the presets first: theirs is the plain name
    let preset = |k: &str| match k { "soundType" => Some("Sound Type"), "sex" => Some("Sex"), "lifeStage" => Some("Life Stage"), "remarks" => Some("Remarks"), _ => None };
    used.extend(fields.iter().filter_map(|k| preset(k)).map(str::to_lowercase));
    fields.iter().map(|k| {
        if let Some(t) = preset(k) { return t.to_string(); }
        let name = line(k);
        let title = (1..).map(|n| if n == 1 { name.clone() } else { format!("{name} {n}") }).find(|t| used.insert(t.to_lowercase())).unwrap_or_default();
        if table == Table::Csv { csv(&title) } else { title }
    }).collect()
}

fn table_head(table: Table, fields: &[String], measured: bool) -> String {
    let (cells, sep): (&[&str], &str) = match table {
        Table::Audacity => return String::new(),
        Table::Raven => (&["Selection", "View", "Channel", "Begin Time (s)", "End Time (s)", "Low Freq (Hz)", "High Freq (Hz)", "Species", "Confidence", "Begin File", "Begin Path",
            "File Offset (s)", "Begin Date", "Begin Clock Time"], "\t"),
        Table::Csv => (&["recording", "site", "date", "time", "species", "score", "start_s", "end_s", "low_hz", "high_hz", "path"], ","),
    };
    cells.iter().map(|s| s.to_string()).chain(field_titles(table, cells, fields)).chain(MEASURES.iter().filter(|_| measured).map(|(_, n, _)| n.to_string())).collect::<Vec<_>>().join(sep) + "\n"
}

/// Write the calls as tables; needs no audio, so recordings on another computer are fine.
#[allow(clippy::too_many_arguments)]
fn tables(j: &ExportJob, table: Table, cat: &Arc<Mutex<Catalog>>, todo: &[i64], by_rec: &HashMap<i64, Vec<Item>>, recs: &HashMap<i64, Rec>, names: &Names, p: &mut Progress) -> Result<bool, String> {
    let dir = PathBuf::from(&j.folder);
    // one CSV has the same columns for every recording
    let measured = |l: &[Item]| l.iter().any(|i| i.call.as_ref().is_some_and(|c| c.values.is_some()));
    let any = by_rec.values().any(|l| measured(l));
    // fields of the labels, the same columns in every table
    let fields: Vec<String> = by_rec.values().flatten().filter_map(|i| i.call.as_ref()?.tags.as_ref()).flat_map(|t| t.iter().filter(|(_, v)| v.as_str() != Some("")).map(|(k, _)| k.clone()))
        .collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    let machine = aw_catalog::machine_name();
    let mut one = String::new();
    for &id in todo {
        if p.cancel.load(Ordering::SeqCst) { return Ok(false); }
        let r = &recs[&id];
        let (path, nyquist) = {
            let c = cat.lock().map_err(err)?;
            let rate: Option<f64> = c.conn.query_row("SELECT sample_rate FROM recording WHERE id = ?1", [id], |x| x.get(0)).map_err(err)?;
            (aw_catalog::recording_path(&c, id, &machine).map_err(err)?, rate.map(|v| v / 2.0))
        };
        let mut calls: Vec<&store::Call> = by_rec[&id].iter().filter_map(|i| i.call.as_ref()).collect();
        calls.sort_by(|a, b| a.t0.total_cmp(&b.t0).then(a.t1.total_cmp(&b.t1)));
        let file = calls.first().and_then(|c| c.path.as_deref()).map_or(r.stem.clone(), |x| x.rsplit(['/', '\\']).next().unwrap_or(x).to_string());
        // files of the same name in several folders: the path tells them apart, also without the files here
        let full = path.map(|x| x.to_string_lossy().into_owned()).unwrap_or_else(|| calls.first().and_then(|c| c.path.clone()).filter(|_| table == Table::Csv).unwrap_or_default());
        let with = if table == Table::Csv { any } else { measured(&by_rec[&id]) };
        let text = table_text(table, r, &file, &full, nyquist, &calls, &fields, with);
        if table == Table::Csv { one += &text; } else {
            write_new(names, &dir, &table_name(&j.name, r), table.ext(), &(table_head(table, &fields, with) + &text))?;
            p.found(1);
        }
        p.step(&*cat.lock().map_err(err)?, Some(file))?;
    }
    if table == Table::Csv && !one.is_empty() {
        write_new(names, &dir, &one_name(&j.name), table.ext(), &(table_head(table, &fields, any) + &one))?;
        p.found(1);
    }
    Ok(true)
}

/// Write a text under the first free name for `rel`. Another program may take a name in between: then the next one.
fn write_new(names: &Names, dir: &Path, rel: &str, ext: &str, text: &str) -> Result<(), String> {
    loop {
        let target = names.free(dir, rel, ext);
        let bad = |e: std::io::Error| format!("{}: {e}", target.display());
        if let Some(d) = target.parent() { std::fs::create_dir_all(d).map_err(bad)?; }
        match std::fs::File::create_new(&target) {
            Ok(mut f) => return f.write_all(text.as_bytes()).map_err(bad),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(bad(e)),
        }
    }
}

/// Name of the table of a recording; {start} and so on have no meaning there.
fn table_name(template: &str, r: &Rec) -> String { file_name(template, r, &Item { t0: 0.0, t1: 0.0, call: None, n: 1 }) }

/// Name of the one CSV: the template when it has no fields, else "calls".
fn one_name(template: &str) -> String {
    if template.contains('{') { "calls".into() } else { table_name(template, &Rec::default()) }
}

/// A cell of text; what a spreadsheet would run as a formula gets an apostrophe (numbers stay numbers).
fn csv(s: &str) -> String {
    let s = if s.starts_with(['=', '+', '-', '@', '\t', '\r']) && s.parse::<f64>().is_err() { format!("'{s}") } else { s.to_string() };
    if s.contains([',', '"', '\n', '\r']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s }
}

fn write_table(names: &Names, dir: &Path, rows: &[Row]) -> Result<(), String> {
    let opt = |x: Option<f64>, d: usize| x.map_or(String::new(), |v| format!("{v:.d$}"));
    let mut t = String::from("file,recording,site,date,time,species,score,start_s,end_s,low_hz,high_hz,clip_start_s,clip_length_s,sample_rate\n");
    for r in rows {
        t += &format!("{},{},{},{},{},{},{},{:.3},{:.3},{},{},{:.3},{:.3},{}\n", csv(&r.file), csv(&r.recording), csv(&r.site), r.date, r.time, csv(&r.class),
            opt(r.score, 4), r.t0, r.t1, opt(r.f0, 1), opt(r.f1, 1), r.clip_start, r.seconds, r.rate);
    }
    write_new(names, dir, "clips", ".csv", &t)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreview { files: usize, seconds: f64,
    /// Seconds × channels, × sample rate, × both, as recorded: what the size follows from.
    channel_seconds: f64, samples_mono: f64, samples: f64,
    /// Recordings whose length is not known yet (their files were not read so far): they count with one file and no seconds.
    unread: usize, calls: usize, recordings: usize, examples: Vec<String>, classes: Vec<(String, usize)> }

/// How many files an export makes and what they are called.
fn preview(c: &Catalog, filter: &Filter, what: &What, name: &str) -> Result<ExportPreview, String> {
    let ids = aw_catalog::query::ids(c, filter).map_err(err)?;
    // species with their numbers whatever is chosen
    let all = match what {
        What::Clips { source, .. } | What::Tables { source, .. } => items(c, &What::Clips { source: source.clone(), classes: vec![], pad_s: 0.0 }, &ids)?,
        What::Recordings { .. } => HashMap::new(),
    };
    let mut classes: HashMap<String, usize> = HashMap::new();
    for it in all.values().flatten() { if let Some(k) = &it.call { *classes.entry(k.class.clone()).or_default() += 1; } }
    let mut classes: Vec<(String, usize)> = classes.into_iter().collect();
    classes.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let by_rec = items(c, what, &ids)?;
    let mut out = ExportPreview { files: 0, seconds: 0.0, unread: 0, channel_seconds: 0.0, samples_mono: 0.0, samples: 0.0, calls: 0, recordings: by_rec.len(), examples: vec![], classes };
    // length, rate, channels
    let audio: HashMap<i64, (f64, f64, f64)> = {
        let mut st = c.conn.prepare("SELECT id, COALESCE(duration_s, 0), COALESCE(sample_rate, 48000), COALESCE(channels, 1) FROM recording").map_err(err)?;
        let v = st.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?)))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
        v
    };
    for id in ids.iter().filter(|i| by_rec.contains_key(i)) {
        let r = if out.examples.len() < 5 { Some(rec(c, *id)?) } else { None };
        let (len, rate, channels) = audio.get(id).copied().unwrap_or((0.0, 48_000.0, 1.0));
        if let What::Tables { table, .. } = what {
            out.calls += by_rec[id].len();
            if *table == Table::Csv { out.files = 1; out.examples = vec![format!("{}.csv", one_name(name))]; continue; }
            out.files += 1;
            if let Some(r) = &r { out.examples.push(table_name(name, r) + table.ext()); }
            continue;
        }
        if len <= 0.0 { out.unread += 1; }
        for it in &by_rec[id] {
            let (n, s) = match what {
                // a call behind the end gives no file, and there is no room before the start or after the end
                What::Clips { .. } if len > 0.0 && it.t0 >= len => (0, 0.0),
                What::Clips { pad_s, .. } => (1, (it.t1 + pad_s).min(if len > 0.0 { len } else { f64::INFINITY }) - (it.t0 - pad_s).max(0.0)),
                What::Recordings { split_s } => (if *split_s > 0.0 { pieces(len, *split_s) } else { 1 }, len),
                What::Tables { .. } => (0, 0.0),
            };
            if let Some(r) = &r {
                for k in 0..n.min(5 - out.examples.len()) {
                    let mut it = match what { What::Recordings { split_s } if *split_s > 0.0 => piece(k, n, *split_s), _ => it.clone() };
                    if !it.t1.is_finite() { it.t1 = len; }
                    out.examples.push(piece_name(name, r, &it, n) + ".wav");
                }
            }
            out.files += n;
            out.calls += usize::from(it.call.is_some());
            out.seconds += s;
            out.channel_seconds += s * channels;
            out.samples_mono += s * rate;
            out.samples += s * rate * channels;
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn export_preview(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter, what: What, name: String) -> Result<ExportPreview, String> {
    let cat = state.get(&project_root)?;
    tauri::async_runtime::spawn_blocking(move || preview(&*cat.lock().map_err(err)?, &filter, &what, &name)).await.map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analysis::tests::{project, Tmp};

    fn job(folder: &Path, what: What) -> ExportJob {
        ExportJob { what, folder: folder.to_string_lossy().into(), name: "{species}/{recording}_{start}".into(), format: audio::SampleFormat::Pcm16, sample_rate: 0, mono: false,
            low_hz: None, high_hz: None, band_of_call: false, peak_db: None, table: true }
    }

    #[test]
    fn names_from_a_template_are_safe_and_never_overwrite() {
        let r = Rec { stem: "A1".into(), site: Some("Moor: Nord/West".into()), start_ms: Some(1_714_536_000_000), offset_min: 120, ..Default::default() };
        let it = Item { t0: 61.5, t1: 63.0, call: None, n: 7 };
        assert_eq!(file_name("{site}/{date}_{time}_{n}", &r, &it), "Moor_ Nord_West/20240501_060101_0007");
        assert_eq!(file_name("../../{recording}{what}", &r, &it), "_/_/A1{what}");
        assert_eq!(file_name("//", &r, &it), "_");
        let d = Tmp::new("names");
        std::fs::create_dir_all(&d.0).unwrap();
        std::fs::write(d.0.join("a.wav"), "mine").unwrap();
        let n = Names::default();
        assert_eq!(n.free(&d.0, "a", ".wav").file_name().unwrap(), "a-2.wav");
        assert_eq!(n.free(&d.0, "A", ".wav").file_name().unwrap(), if d.0.join("A.wav").exists() { "A-3.wav" } else { "A.wav" });
    }

    #[test]
    fn clips_of_detections_with_room_filter_and_table() {
        let dir = Tmp::new("export");
        let (cat, ids) = project(&dir.0);
        let jid = aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap();
        crate::analysis::run("detect", r#"{"name":"Tone","params":{"freqMin":3000,"freqMax":5000}}"#, &cat, &ids, &mut Progress::silent(jid, 3)).unwrap();
        let run_id = aw_catalog::runs::list_runs(&cat.lock().unwrap()).unwrap()[0].id;
        let out = dir.0.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let what = What::Clips { source: Source::Run { run_id, min_score: 0.0 }, classes: vec![], pad_s: 0.5 };
        let j = ExportJob { band_of_call: true, peak_db: Some(-3.0), sample_rate: 16_000, ..job(&out, what) };
        let mut p = Progress::silent(jid, 3);
        assert!(run(j, &cat, &ids, &mut p).unwrap());
        assert_eq!(p.event().detections, 4);
        let table = std::fs::read_to_string(out.join("clips.csv")).unwrap();
        assert_eq!(table.lines().count(), 5, "{table}");
        let first = table.lines().nth(1).unwrap().split(',').next().unwrap().to_string();
        assert!(first.starts_with("Tone/A_20240501_040000_0004.9") || first.starts_with("Tone/A_20240501_040000_0005.0"), "{first}");
        let (c, sr) = audio::read(&out.join(&first), 0.0, f64::INFINITY).unwrap();
        assert_eq!(sr, 16_000);
        assert!((c[0].len() as f64 / 16_000.0 - 1.5).abs() < 0.05, "0.5 s call with 0.5 s on both sides: {}", c[0].len());
        assert!((c[0].iter().fold(0.0f32, |m, v| m.max(v.abs())) - 0.708).abs() < 0.01);
        let bytes = std::fs::read(out.join(&first)).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("Species Auto ID: Tone") && text.contains("Timestamp: 2024-05-01T04:00:0"), "GUANO");
    }

    /// A box behind the end of the file (a table of another recording was imported) is reported; the other clips come out.
    #[test]
    fn a_call_outside_the_file_does_not_stop_the_others() {
        let dir = Tmp::new("outside");
        let (cat, ids) = project(&dir.0);
        let jid = aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap();
        let run_id = {
            let c = &mut *cat.lock().unwrap();
            let run = aw_catalog::runs::ensure_run(c, &aw_catalog::runs::RunSpec { kind: "imported".into(), model: "t".into(), model_version: None, params_json: "{}".into() }).unwrap();
            let det = |t0: f64| aw_catalog::runs::Det { t0, t1: t0 + 1.0, f0: None, f1: None, class: "x".into(), score: 1.0 };
            aw_catalog::runs::store_results(c, run, ids[0], &[det(1.0), det(5000.0), det(3.0)]).unwrap();
            run
        };
        let out = dir.0.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let what = What::Clips { source: Source::Run { run_id, min_score: 0.0 }, classes: vec![], pad_s: 0.0 };
        let mut p = Progress::silent(jid, 3);
        assert!(run(job(&out, what), &cat, &ids, &mut p).unwrap());
        assert_eq!((p.event().detections, p.event().errors), (2, 1));
        assert_eq!(std::fs::read_to_string(out.join("clips.csv")).unwrap().lines().count(), 3);
        let errors = aw_catalog::runs::job_errors(&cat.lock().unwrap(), jid).unwrap();
        assert!(errors.len() == 1 && errors[0].1.contains("5000"), "{errors:?}");
    }

    #[test]
    fn recordings_split_into_pieces() {
        let dir = Tmp::new("split");
        let (cat, ids) = project(&dir.0);
        let jid = aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap();
        let out = dir.0.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let j = ExportJob { name: "{recording}".into(), ..job(&out, What::Recordings { split_s: 8.0 }) };
        let mut p = Progress::silent(jid, 3);
        run(j, &cat, &ids, &mut p).unwrap();
        assert_eq!((p.event().detections, p.event().errors), (6, 1));
        let len = |n: &str| audio::duration(&out.join(n)).unwrap().unwrap();
        assert_eq!([len("A_20240501_040000_0001.wav"), len("A_20240501_040000_0003.wav")], [8.0, 4.0]);
        assert!(check(job(Path::new("relative"), What::Recordings { split_s: 0.0 })).is_err());
    }

    #[test]
    fn text_of_a_table_is_no_formula() {
        assert_eq!(["=1+1", "@SUM(A1)", "-x", "+49 1", "\t=1"].map(csv), ["'=1+1", "'@SUM(A1)", "'-x", "'+49 1", "'\t=1"]);
        assert_eq!(["-3", "+2.5", "Strix aluco", "a,b", "say \"x\"", "a\rb", ""].map(csv), ["-3", "+2.5", "Strix aluco", "\"a,b\"", "\"say \"\"x\"\"\"", "\"a\rb\"", ""]);
        assert_eq!(csv("=A1,B1"), "\"'=A1,B1\"");
        assert!(table_head(Table::Csv, &["=x".into()], false).contains(",'=x"));
    }

    #[test]
    fn no_two_columns_of_a_table_have_one_name() {
        let fields = ["Path", "Sound Type", "channel", "peak freq (hz)", "sex", "sound type", "soundType"].map(String::from);
        for (table, sep) in [(Table::Raven, '\t'), (Table::Csv, ',')] {
            let head = table_head(table, &fields, true).trim_end().to_lowercase();
            let all: Vec<&str> = head.split(sep).collect();
            assert_eq!(all.iter().collect::<HashSet<_>>().len(), all.len(), "{head}");
            assert!(head.contains(&format!("{sep}sound type 2{sep}")) && head.contains(&format!("{sep}peak freq (hz) 2{sep}")), "{head}");
        }
        assert!(table_head(Table::Raven, &["Sound Type".into()], false).ends_with("\tSound Type\n"), "alone it keeps its name");
    }

    #[test]
    fn calls_as_tables() {
        let dir = Tmp::new("tables");
        let (cat, ids) = project(&dir.0);
        let jid = aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap();
        crate::analysis::run("detect", r#"{"name":"Tone","params":{"freqMin":3000,"freqMax":5000}}"#, &cat, &ids, &mut Progress::silent(jid, 3)).unwrap();
        let run_id = aw_catalog::runs::list_runs(&cat.lock().unwrap()).unwrap()[0].id;
        let out = dir.0.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let source = Source::Run { run_id, min_score: 0.0 };
        let go = |table, name: &str| {
            let what = What::Tables { source: source.clone(), classes: vec![], table, floor_hz: 250.0 };
            let mut p = Progress::silent(jid, 3);
            assert!(run(ExportJob { name: name.into(), ..job(&out, what) }, &cat, &ids, &mut p).unwrap());
            p.event().detections
        };
        let say = |table, name: &str| preview(&cat.lock().unwrap(), &Filter::default(), &What::Tables { source: source.clone(), classes: vec![], table, floor_hz: 250.0 }, name).unwrap();
        let p = say(Table::Raven, "raven/{recording}");
        assert_eq!((p.files, p.calls, p.examples[0].as_str()), (2, 4, "raven/A_20240501_040000.Table.1.selections.txt"));
        assert_eq!(say(Table::Csv, "{recording}").examples, ["calls.csv"]);
        // a table that is there already stays as it is
        std::fs::create_dir_all(out.join("raven")).unwrap();
        std::fs::write(out.join("raven/B.Table.1.selections.txt"), "mine").unwrap();
        write_new(&Names::default(), &out, "raven/B", Table::Raven.ext(), "new").unwrap();
        assert_eq!(std::fs::read_to_string(out.join("raven/B.Table.1.selections.txt")).unwrap(), "mine");
        assert_eq!(std::fs::read_to_string(out.join("raven/B-2.Table.1.selections.txt")).unwrap(), "new");
        assert_eq!(go(Table::Raven, "raven/{recording}"), 2);
        let t = std::fs::read_to_string(out.join("raven/A_20240501_040000.Table.1.selections.txt")).unwrap();
        let rows: Vec<Vec<&str>> = t.lines().map(|l| l.split('\t').collect()).collect();
        assert!(rows.len() > 1 && rows.iter().all(|r| r.len() == 14), "{t}");
        assert_eq!((rows[0][3], rows[0][9], rows[1][7], rows[1][9], rows[1][12]), ("Begin Time (s)", "Begin File", "Tone", "A_20240501_040000.wav", "2024-05-01"));
        assert!(Path::new(rows[1][10]).is_file(), "Begin Path is the audio file: {}", rows[1][10]);
        assert_eq!(go(Table::Audacity, "{recording}"), 2);
        let t = std::fs::read_to_string(out.join("A_20240501_040000.txt")).unwrap();
        assert!(t.lines().nth(1).unwrap().starts_with("\\\t"), "{t}");
        crate::analysis::run("measure", &format!(r#"{{"source":{{"kind":"run","runId":{run_id},"minScore":0}},"floorHz":250}}"#), &cat, &ids, &mut Progress::silent(jid, 3)).unwrap();
        assert_eq!((go(Table::Csv, "{recording}"), go(Table::Csv, "all calls")), (1, 1));
        let t = std::fs::read_to_string(out.join("calls.csv")).unwrap();
        assert_eq!(t.lines().count(), 5, "{t}");
        assert_eq!(t.lines().next().unwrap().split(',').count(), 37);
        assert!(t.lines().skip(1).all(|l| Path::new(l.split(',').nth(10).unwrap()).is_file()), "the path of each file: {t}");
        assert!(t.lines().skip(1).all(|l| l.split(',').nth(11).unwrap().parse::<f64>().is_ok_and(|f| (3000.0..5000.0).contains(&f))), "peak frequency: {t}");
        assert!(out.join("all calls.csv").is_file());
    }

    /// 65 s in blocks of 30 s: no seams, the same as filtered and resampled in one go; {end} is a number.
    #[test]
    fn long_recordings_are_converted_block_by_block() {
        let dir = Tmp::new("blocks");
        let (cat, ids) = project(&dir.0);
        let p = dir.0.join("A_20240501_040000.wav");
        std::fs::remove_file(&p).unwrap();
        let mut seed = 3u32;
        let x: Vec<f32> = (0..22_050 * 65 + 777).map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (0.3 * (i as f64 * 0.37).sin() + 0.2 * (seed as f64 / 4_294_967_296.0 - 0.5)) as f32
        }).collect();
        audio::write_wav(&p, &[x.clone(), x.iter().map(|v| -v * 0.5).collect()], 22_050, audio::SampleFormat::Float32, None).unwrap();
        let (out, jid) = (dir.0.join("out"), aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap());
        std::fs::create_dir_all(&out).unwrap();
        let j = ExportJob { name: "{recording}_{start}-{end}".into(), format: audio::SampleFormat::Float32, sample_rate: 16_000, low_hz: Some(300.0), high_hz: Some(6000.0),
            peak_db: Some(-6.0), ..job(&out, What::Recordings { split_s: 0.0 }) };
        run(j.clone(), &cat, &ids[..1], &mut Progress::silent(jid, 1)).unwrap();
        let (got, rate) = audio::read(&out.join("A_20240501_040000_0000.00-0065.04.wav"), 0.0, f64::INFINITY).unwrap();
        let mut want = x;
        filter::band_pass(&mut want, 22_050, Some(300.0), Some(6000.0));
        let want = filter::resample(&want, 22_050, 16_000);
        let g = filter::peak_gain(&[want.clone()], -6.0);
        assert_eq!((got.len(), rate), (2, 16_000));
        assert!(got[0].len().abs_diff(want.len()) <= 1, "{} {}", got[0].len(), want.len());
        let worst = got[0].iter().zip(&want).map(|(a, b)| (a - b * g).abs()).fold(0.0, f32::max);
        assert!(worst < 1e-3, "{worst}");
        // a piece that starts between two seconds
        run(ExportJob { what: What::Recordings { split_s: 40.5 }, peak_db: None, name: "p_{n}".into(), ..j }, &cat, &ids[..1], &mut Progress::silent(jid, 1)).unwrap();
        let (got, _) = audio::read(&out.join("p_0002.wav"), 0.0, f64::INFINITY).unwrap();
        let at = 40.5 * 16_000.0;
        let worst = got[0].iter().zip(&want[at as usize..]).map(|(a, b)| (a - b).abs()).fold(0.0, f32::max);
        assert!(worst < 1e-3, "{worst}");
        assert!(std::fs::read_dir(&out).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".part")), "nothing left over");
    }

    #[test]
    fn the_preview_says_what_is_written() {
        let dir = Tmp::new("preview");
        let (cat, ids) = project(&dir.0);
        let jid = aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap();
        for (k, split_s, name) in [(0, 8.0, "{recording}"), (1, 9.8, "{recording}"), (2, 8.0, "{date}/{start}_{end}"), (3, 0.0, "{recording}"), (4, 50.0, "{recording}")] {
            let out = dir.0.join(format!("out{k}"));
            std::fs::create_dir_all(&out).unwrap();
            let what = What::Recordings { split_s };
            let p = preview(&cat.lock().unwrap(), &Filter::default(), &what, name).unwrap();
            run(ExportJob { name: name.into(), ..job(&out, what) }, &cat, &ids[..2], &mut Progress::silent(jid, 2)).unwrap();
            let table = std::fs::read_to_string(out.join("clips.csv")).unwrap();
            let files: HashSet<&str> = table.lines().skip(1).map(|l| l.split(',').next().unwrap()).collect();
            // the third recording is broken and counts in the preview only
            assert_eq!(p.files / 3 * 2, files.len(), "{split_s} {name}");
            let first = files.len() / 2;
            assert!(p.examples.iter().take(first).all(|e| files.contains(e.as_str())), "{:?} {files:?}", p.examples);
        }
    }

    /// Pieces whose borders lie between two samples: none is missing, none is there twice.
    #[test]
    fn pieces_join_without_a_seam() {
        let dir = Tmp::new("seam");
        let (cat, ids) = project(&dir.0);
        let p = dir.0.join("A_20240501_040000.wav");
        std::fs::remove_file(&p).unwrap();
        let x: Vec<f32> = (0..8000 * 12).map(|i| (i % 30_000) as f32 / 32_768.0).collect();
        audio::write_wav(&p, &[x.clone()], 8000, audio::SampleFormat::Float32, None).unwrap();
        let (out, jid) = (dir.0.join("out"), aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap());
        std::fs::create_dir_all(&out).unwrap();
        let j = ExportJob { name: "{n}".into(), format: audio::SampleFormat::Float32, ..job(&out, What::Recordings { split_s: 1.000_062_5 }) };
        run(j, &cat, &ids[..1], &mut Progress::silent(jid, 1)).unwrap();
        let got: Vec<f32> = (1..=12).flat_map(|n| audio::read(&out.join(format!("{n:04}.wav")), 0.0, f64::INFINITY).unwrap().0.remove(0)).collect();
        assert_eq!(got.len(), x.len());
        assert!(got == x);
    }

    #[test]
    fn the_preview_knows_the_ends_of_a_recording() {
        let dir = Tmp::new("ends");
        let (cat, ids) = project(&dir.0);
        let c = &mut *cat.lock().unwrap();
        let run_id = aw_catalog::runs::ensure_run(c, &aw_catalog::runs::RunSpec { kind: "imported".into(), model: "t".into(), model_version: None, params_json: "{}".into() }).unwrap();
        let det = |t0: f64| aw_catalog::runs::Det { t0, t1: t0 + 1.0, f0: None, f1: None, class: "x".into(), score: 1.0 };
        aw_catalog::runs::store_results(c, run_id, ids[0], &[det(0.0), det(10.0), det(19.0), det(50.0)]).unwrap();
        let what = What::Clips { source: Source::Run { run_id, min_score: 0.0 }, classes: vec![], pad_s: 0.5 };
        let p = preview(c, &Filter::default(), &what, "{recording}").unwrap();
        assert_eq!((p.files, p.seconds, p.unread), (3, 1.5 + 2.0 + 1.5, 0));
        c.conn.execute("UPDATE recording SET duration_s = NULL WHERE id = ?1", [ids[1]]).unwrap();
        let p = preview(c, &Filter::default(), &What::Recordings { split_s: 8.0 }, "{recording}").unwrap();
        assert_eq!((p.files, p.seconds, p.unread), (3 + 1 + 3, 40.0, 1));
    }

    /// A file stands where a folder is needed: that clip is reported, the others are written.
    #[test]
    fn a_clip_that_cannot_be_written_does_not_stop_the_others() {
        let dir = Tmp::new("blocked");
        let (cat, ids) = project(&dir.0);
        let jid = aw_catalog::runs::create_job(&cat.lock().unwrap(), "export", "{}", "{}").unwrap();
        let run_id = {
            let c = &mut *cat.lock().unwrap();
            let run = aw_catalog::runs::ensure_run(c, &aw_catalog::runs::RunSpec { kind: "imported".into(), model: "t".into(), model_version: None, params_json: "{}".into() }).unwrap();
            let det = |t0: f64, class: &str| aw_catalog::runs::Det { t0, t1: t0 + 1.0, f0: None, f1: None, class: class.into(), score: 1.0 };
            aw_catalog::runs::store_results(c, run, ids[0], &[det(1.0, "a"), det(2.0, "b"), det(3.0, "a")]).unwrap();
            run
        };
        let out = dir.0.join("out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("b"), "mine").unwrap();
        let what = What::Clips { source: Source::Run { run_id, min_score: 0.0 }, classes: vec![], pad_s: 0.0 };
        let mut p = Progress::silent(jid, 3);
        assert!(run(job(&out, what), &cat, &ids, &mut p).unwrap());
        assert_eq!((p.event().detections, p.event().errors), (2, 1));
        assert_eq!(std::fs::read_to_string(out.join("clips.csv")).unwrap().lines().count(), 3);
        assert_eq!(std::fs::read_to_string(out.join("b")).unwrap(), "mine");
        assert!(std::fs::read_dir(&out).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".part")));
    }
}
