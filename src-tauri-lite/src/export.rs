// ═══════════════════════════════════════════════════════════════════════
// export.rs — page "Deliver": audio out of the project as new WAV files
//
// Clips of labels or detections, whole recordings (converted) or recordings
// split into pieces; with filter, level, sample rate, names from a template,
// GUANO metadata and a table of everything written. Originals are only read;
// files that exist already are never overwritten.
// ═══════════════════════════════════════════════════════════════════════

use aw_analysis::filter;
use aw_catalog::analysis::{self as store, Source};
use aw_catalog::{audio, query::Filter, Catalog};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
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

/// Files to write, by recording.
fn items(c: &Catalog, what: &What, ids: &[i64]) -> Result<HashMap<i64, Vec<Item>>, String> {
    let mut out: HashMap<i64, Vec<Item>> = HashMap::new();
    match what {
        What::Clips { source, classes, .. } => {
            let want: HashSet<i64> = ids.iter().copied().collect();
            let keep: HashSet<&str> = classes.iter().map(|s| s.as_str()).collect();
            let calls = store::calls(c, &Filter::default(), source, crate::analysis::MEASURE_V, usize::MAX >> 1).map_err(err)?.0;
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
    fn free(&self, dir: &Path, rel: &str) -> PathBuf {
        let mut used = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for i in 1.. {
            let name = if i == 1 { format!("{rel}.wav") } else { format!("{rel}-{i}.wav") };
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
    let mut rows: Vec<Row> = Vec::new();
    // files that could not be written, by recording; the others of the recording are written all the same
    let mut failed: Vec<(i64, String)> = Vec::new();
    let finished = crate::analysis::each(cat, &todo, p, |id, path, cancel| {
        let r = &recs[&id];
        let mut list = by_rec[&id].clone();
        let mut pad = 0.0;
        match &j.what {
            What::Clips { pad_s, .. } => pad = *pad_s,
            What::Recordings { split_s } if *split_s > 0.0 => {
                let total = audio::duration(path).map_err(err)?.ok_or("length unknown")?;
                let n = (total / split_s).ceil().max(1.0) as usize;
                // a rest under a tenth of a piece stays with the last one
                let n = if n > 1 && total - (n - 1) as f64 * split_s < split_s * 0.1 { n - 1 } else { n };
                list = (0..n).map(|k| Item { t0: k as f64 * split_s, t1: if k + 1 == n { f64::INFINITY } else { (k + 1) as f64 * split_s }, call: None, n: k + 1 }).collect();
            }
            _ => {}
        }
        // pieces of one recording under the same name: tell them apart
        let several = matches!(j.what, What::Recordings { .. }) && list.len() > 1 && !["{start}", "{time}", "{n}", "{end}"].iter().any(|k| j.name.contains(k));
        let length = audio::duration(path).map_err(err)?.unwrap_or(f64::INFINITY);
        let (mut out, mut bad) = (Vec::new(), Vec::<String>::new());
        for it in &list {
            if cancel.load(Ordering::SeqCst) { break; }
            if it.t0 >= length { bad.push(format!("no audio at {:.2} s, the recording ends at {length:.2} s", it.t0)); continue; }
            let from = (it.t0 - pad).max(0.0);
            // the filter needs a little run-up; it is cut off again
            let lead = from.min(0.25);
            let (mut ch, sr) = match audio::read(path, from - lead, if it.t1.is_finite() { it.t1 + pad + 0.25 } else { it.t1 }) {
                Ok(x) => x,
                // a damaged file says the same for every call: once is enough
                Err(e) => { let e = e.to_string(); if !bad.contains(&e) { bad.push(e); } continue; }
            };
            if ch.first().is_none_or(|c| c.is_empty()) { bad.push(format!("no audio at {:.2} s", it.t0)); continue; }
            if j.mono { ch = vec![audio::mono(ch)]; }
            let (lo, hi) = match (&it.call, j.band_of_call) {
                (Some(c), true) => (c.f0.or(j.low_hz), c.f1.or(j.high_hz)),
                _ => (j.low_hz, j.high_hz),
            };
            let skip = (lead * sr as f64).round() as usize;
            let keep = if it.t1.is_finite() { ((it.t1 + pad - from) * sr as f64).round() as usize } else { usize::MAX };
            for c in ch.iter_mut() {
                filter::band_pass(c, sr, lo, hi);
                c.drain(..skip.min(c.len()));
                c.truncate(keep);
            }
            let rate = if j.sample_rate == 0 { sr } else { j.sample_rate };
            if rate != sr { for c in ch.iter_mut() { *c = filter::resample(c, sr, rate); } }
            if it.call.is_some() { for c in ch.iter_mut() { filter::fade(c, rate, 0.005); } }
            if let Some(db) = j.peak_db { let g = filter::peak_gain(&ch, db); for v in ch.iter_mut().flatten() { *v *= g; } }
            let seconds = ch[0].len() as f64 / rate as f64;
            let mut rel = file_name(&j.name, r, it);
            if several { rel += &format!("_{:04}", it.n); }
            let target = names.free(&dir, &rel);
            if let Some(d) = target.parent() { std::fs::create_dir_all(d).map_err(err)?; }
            audio::write_wav(&target, &ch, rate, j.format, Some(&guano(r, it, from, rate, seconds))).map_err(|e| format!("{}: {e}", target.display()))?;
            let (date, time) = wall(r, it.t0).unwrap_or_default();
            out.push(Row { file: target.strip_prefix(&dir).unwrap_or(&target).to_string_lossy().replace('\\', "/"), recording: r.stem.clone(),
                class: it.call.as_ref().map(|c| c.class.clone()).unwrap_or_default(), score: it.call.as_ref().and_then(|c| c.score),
                t0: it.t0, t1: if it.t1.is_finite() { it.t1 } else { from + seconds }, f0: it.call.as_ref().and_then(|c| c.f0), f1: it.call.as_ref().and_then(|c| c.f1),
                clip_start: from, seconds, rate, site: r.site.clone().unwrap_or_default(), date, time });
        }
        Ok((out, bad))
    }, |_, id, (r, bad)| { let n = r.len(); rows.extend(r); failed.extend(bad.into_iter().map(|e| (id, e))); Ok(n) })?;
    for (id, e) in &failed { p.error(&*cat.lock().map_err(err)?, *id, e)?; }
    if j.table && !rows.is_empty() {
        rows.sort_by(|a, b| a.file.cmp(&b.file));
        write_table(&dir, &rows)?;
    }
    Ok(finished)
}

fn csv(s: &str) -> String { if s.contains([',', '"', '\n']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s.into() } }

fn write_table(dir: &Path, rows: &[Row]) -> Result<(), String> {
    let path = (1..).map(|i| dir.join(if i == 1 { "clips.csv".into() } else { format!("clips-{i}.csv") })).find(|p| !p.exists()).unwrap();
    let mut w = std::io::BufWriter::new(std::fs::File::create(&path).map_err(err)?);
    let opt = |x: Option<f64>, d: usize| x.map_or(String::new(), |v| format!("{v:.d$}"));
    writeln!(w, "file,recording,site,date,time,species,score,start_s,end_s,low_hz,high_hz,clip_start_s,clip_length_s,sample_rate").map_err(err)?;
    for r in rows {
        writeln!(w, "{},{},{},{},{},{},{},{:.3},{:.3},{},{},{:.3},{:.3},{}", csv(&r.file), csv(&r.recording), csv(&r.site), r.date, r.time, csv(&r.class),
            opt(r.score, 4), r.t0, r.t1, opt(r.f0, 1), opt(r.f1, 1), r.clip_start, r.seconds, r.rate).map_err(err)?;
    }
    w.flush().map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreview { files: usize, seconds: f64, recordings: usize, examples: Vec<String>, classes: Vec<(String, usize)> }

/// How many files an export makes and what they are called.
#[tauri::command]
pub async fn export_preview(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter, what: What, name: String) -> Result<ExportPreview, String> {
    let cat = state.get(&project_root)?;
    tauri::async_runtime::spawn_blocking(move || {
        let c = cat.lock().map_err(err)?;
        let ids = aw_catalog::query::ids(&c, &filter).map_err(err)?;
        // species with their numbers whatever is chosen
        let all = match &what { What::Clips { source, pad_s, .. } => items(&c, &What::Clips { source: source.clone(), classes: vec![], pad_s: *pad_s }, &ids)?, w => items(&c, w, &ids)? };
        let mut classes: HashMap<String, usize> = HashMap::new();
        for it in all.values().flatten() { if let Some(k) = &it.call { *classes.entry(k.class.clone()).or_default() += 1; } }
        let mut classes: Vec<(String, usize)> = classes.into_iter().collect();
        classes.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let by_rec = items(&c, &what, &ids)?;
        let mut out = ExportPreview { files: 0, seconds: 0.0, recordings: by_rec.len(), examples: vec![], classes };
        let secs: HashMap<i64, f64> = {
            let mut st = c.conn.prepare("SELECT id, COALESCE(duration_s, 0) FROM recording").map_err(err)?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
            v
        };
        for id in ids.iter().filter(|i| by_rec.contains_key(i)) {
            let r = if out.examples.len() < 5 { Some(rec(&c, *id)?) } else { None };
            for it in &by_rec[id] {
                let (n, s) = match &what {
                    What::Clips { pad_s, .. } => (1, it.t1 - it.t0 + 2.0 * pad_s),
                    What::Recordings { split_s } => { let d = secs.get(id).copied().unwrap_or(0.0); (if *split_s > 0.0 { (d / split_s).ceil().max(1.0) as usize } else { 1 }, d) }
                };
                out.files += n;
                out.seconds += s;
                if let Some(r) = r.as_ref().filter(|_| out.examples.len() < 5) { out.examples.push(format!("{}.wav", file_name(&name, r, &Item { t1: if it.t1.is_finite() { it.t1 } else { secs.get(id).copied().unwrap_or(0.0) }, ..it.clone() }))); }
            }
        }
        Ok(out)
    }).await.map_err(err)?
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
        assert_eq!(n.free(&d.0, "a").file_name().unwrap(), "a-2.wav");
        assert_eq!(n.free(&d.0, "A").file_name().unwrap(), if d.0.join("A.wav").exists() { "A-3.wav" } else { "A.wav" });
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
}
