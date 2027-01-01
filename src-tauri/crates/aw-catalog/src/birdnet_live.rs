//! Import of BirdNET Live sessions (the phone app's Share export / upload destination).
//!
//! An upload destination (Nextcloud File Drop, WebDAV server) holds
//!
//! ```text
//! .birdnet-live/<deviceCode>.json                     one registration per device (participant)
//! <deviceCode>/BirdNET_Live_<start>_#<n>[_<name>].zip one ZIP per session
//! ```
//!
//! or, when the server refused folders, the same names with `/` folded into `__`. A ZIP holds the
//! session JSON (always), optional audio (`<prefix>.<ext>` = whole recording, `<prefix>_clip_NNN_<species>.<ext>`
//! = one analysis window per detection, `aru_cycles/<prefix>_cycle_NNN.<ext>` = ARU cycles),
//! `<prefix>.metadata.json` (app, device, model), `<prefix>.gpx` (survey track) and other documents.
//!
//! Import: the audio is unpacked into a managed folder of the project (the source folder is often
//! a sync folder and stays untouched), each audio file becomes a recording, the detections become
//! one `imported` run per model and settings, confirmed detections become own labels, rejected ones
//! keep that review. A session is imported once (by its uuid); sessions without audio are reported.
//!
//! Format read from birdnet-live-app `lib/features/history/session_export.dart` (upstream 33a682dd).

use crate::runs::RunSpec;
use crate::{Catalog, Result, new_uid, now_ms};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

pub const REGISTRATION_FOLDER: &str = ".birdnet-live";
const FLAT_SEP: &str = "__";
/// Largest registration read, fetched or accepted (the app writes a few hundred bytes).
pub const MAX_REGISTRATION: u64 = 64 << 10;
const AUDIO_EXT: [&str; 8] = ["flac", "wav", "mp3", "ogg", "opus", "m4a", "aac", "mp4"];

/// Detections of BirdNET Live have no frequency band.
const META_ORIGIN: &str = "birdnet-live";

// ── Source folder ────────────────────────────────────────────────────────

/// Device registration written by the app when it joins a destination.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Registration {
    pub device_code: String,
    pub participant: Option<String>,
    pub platform: Option<String>,
    pub app_version: Option<String>,
    pub joined_at: Option<String>,
}

/// One session ZIP in the source folder.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    /// Path relative to the source folder, `/`-separated.
    pub rel_path: String,
    pub device_code: Option<String>,
    /// File name without `.zip` and without a File Drop copy number (`… (2)`).
    pub stem: String,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceScan {
    pub bundles: Vec<Bundle>,
    pub registrations: Vec<Registration>,
    /// Older copies of the same session file (File Drop keeps them as `name (2).zip`), skipped.
    pub older_copies: usize,
    /// Registrations left out, with the reason.
    pub skipped: Vec<(String, String)>,
}

fn is_device_code(s: &str) -> bool { s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit()) }

/// `BirdNET_Live_x (2)` → `BirdNET_Live_x`.
fn strip_copy_number(stem: &str) -> &str {
    if let Some(open) = stem.rfind(" (") {
        let tail = &stem[open + 2..];
        if tail.ends_with(')') && tail[..tail.len() - 1].bytes().all(|b| b.is_ascii_digit()) && tail.len() > 1 {
            return &stem[..open];
        }
    }
    stem
}

/// Device code and session stem of a ZIP path (folder layout or flat layout); None = not a session ZIP.
pub fn classify_zip(rel_path: &str) -> Option<(Option<String>, String)> {
    let (dir, file) = rel_path.rsplit_once('/').unwrap_or(("", rel_path));
    let stem = file.strip_suffix(".zip").or_else(|| file.strip_suffix(".ZIP"))?;
    let (code, stem) = match stem.split_once(FLAT_SEP) {
        Some((c, s)) if is_device_code(c) => (Some(c.to_string()), s),
        _ => {
            let parent = dir.rsplit('/').next().unwrap_or("");
            (is_device_code(parent).then(|| parent.to_string()), stem)
        }
    };
    if !stem.starts_with("BirdNET_Live_") { return None; }
    Some((code, strip_copy_number(stem).to_string()))
}

pub fn parse_registration(text: &str, fallback_code: &str) -> Option<Registration> {
    let v: Value = serde_json::from_str(text).ok()?;
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty()).map(String::from);
    Some(Registration {
        device_code: s("deviceCode").unwrap_or_else(|| fallback_code.to_string()),
        participant: s("participant"), platform: s("platform"), app_version: s("appVersion"), joined_at: s("joinedAt"),
    })
}

/// Device code of a registration path (`.birdnet-live/<code>.json` or `.birdnet-live__<code>.json`); None = no registration.
pub fn registration_code(rel_path: &str) -> Option<&str> {
    let (dir, file) = rel_path.rsplit_once('/').unwrap_or(("", rel_path));
    let stem = file.strip_suffix(".json")?;
    if dir.rsplit('/').next() == Some(REGISTRATION_FOLDER) { return Some(stem); }
    stem.strip_prefix(REGISTRATION_FOLDER)?.strip_prefix(FLAT_SEP)
}

/// Text of a registration file; Err = larger than one can be.
fn read_registration(path: &Path) -> std::result::Result<Option<String>, String> {
    let Ok(f) = std::fs::File::open(path) else { return Ok(None) };
    let mut b = Vec::new();
    if f.take(MAX_REGISTRATION + 1).read_to_end(&mut b).is_err() { return Ok(None); }
    if b.len() as u64 > MAX_REGISTRATION { return Err(format!("too large for a registration (more than {} KB)", MAX_REGISTRATION >> 10)); }
    Ok(String::from_utf8(b).ok())
}

fn mtime_ms(m: &std::fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64)
}

/// Session ZIPs and device registrations under `dir` (three folder levels deep). Of several copies
/// of one session file, the newest is kept.
pub fn scan_source(dir: &Path) -> Result<SourceScan> {
    let mut out = SourceScan::default();
    let mut stack = vec![(dir.to_path_buf(), String::new(), 0usize)];
    let mut zips: Vec<Bundle> = Vec::new();
    while let Some((abs, rel, depth)) = stack.pop() {
        for e in std::fs::read_dir(&abs)? {
            // An entry that cannot be read is an error, not a shorter list: sessions would be missing silently.
            let e = e?;
            let name = e.file_name().to_string_lossy().to_string();
            let rel_path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let meta = match e.metadata() {
                Ok(m) => m,
                Err(x) if x.kind() == std::io::ErrorKind::NotFound => continue,   // gone meanwhile
                Err(x) => return Err(format!("{rel_path}: {x}").into()),
            };
            if meta.is_dir() {
                if depth < 3 { stack.push((e.path(), rel_path, depth + 1)); }
                continue;
            }
            if let Some(code) = registration_code(&rel_path) {
                match read_registration(&e.path()) {
                    Ok(t) => out.registrations.extend(t.and_then(|t| parse_registration(&t, code))),
                    Err(why) => out.skipped.push((rel_path, why)),
                }
                continue;
            }
            if let Some((device_code, stem)) = classify_zip(&rel_path) {
                zips.push(Bundle { rel_path, device_code, stem, size: meta.len(), mtime_ms: mtime_ms(&meta) });
            }
        }
    }
    // Newest copy per (device, stem).
    zips.sort_by(|a, b| (&a.device_code, &a.stem, b.mtime_ms).cmp(&(&b.device_code, &b.stem, a.mtime_ms)));
    let mut seen = HashSet::new();
    for z in zips {
        if seen.insert((z.device_code.clone(), z.stem.clone())) { out.bundles.push(z); } else { out.older_copies += 1; }
    }
    out.bundles.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    out.registrations.sort_by(|a, b| a.device_code.cmp(&b.device_code));
    out.registrations.dedup_by(|a, b| a.device_code == b.device_code);
    Ok(out)
}

// ── Session JSON ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionDet {
    pub timestamp_ms: i64,
    /// Offset into the exported audio timeline (whole recording), seconds.
    pub begin_s: f64,
    pub scientific: String,
    pub common: String,
    pub confidence: f64,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub alt: Option<f64>,
    /// unreviewed / confirmed / rejected
    pub review: String,
    pub note: Option<String>,
    /// auto / manual / manualGlobal …
    pub source: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AruCycle { pub index: i64, pub start_ms: i64, pub end_ms: Option<i64> }

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Session {
    pub uuid: String,
    /// live / pointCount / survey / aru
    pub kind: String,
    pub display_name: String,
    pub custom_name: Option<String>,
    pub session_number: Option<i64>,
    pub start_ms: i64,
    pub end_ms: Option<i64>,
    pub observer: Option<String>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub alt: Option<f64>,
    pub location_name: Option<String>,
    pub window_s: f64,
    pub clip_context_s: f64,
    pub confidence_threshold: Option<f64>,
    pub recording_mode: Option<String>,
    pub detections: Vec<SessionDet>,
    pub aru_cycles: Vec<AruCycle>,
    /// Audio model name / version (from the embedded or side metadata).
    pub model: Option<String>,
    pub model_version: Option<String>,
    pub app_version: Option<String>,
    pub device: Option<String>,
    pub os: Option<String>,
}

fn ts(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_str).and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|t| t.timestamp_millis())
}
fn st(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty()).map(String::from)
}
fn num(v: &Value, k: &str) -> Option<f64> { v.get(k).and_then(Value::as_f64) }

/// Fill model/app/device fields from a metadata object (top-level `meta` or `<prefix>.metadata.json`).
fn apply_metadata(s: &mut Session, m: &Value) {
    if let Some(a) = m.get("audioModel") {
        s.model = s.model.take().or_else(|| st(a, "name"));
        s.model_version = s.model_version.take().or_else(|| st(a, "version"));
    }
    if let Some(app) = m.get("app") { s.app_version = s.app_version.take().or_else(|| st(app, "version")); }
    let text = |v: Option<&Value>| v.map(|x| match x { Value::String(s) => s.clone(), o => o.to_string() });
    s.device = s.device.take().or_else(|| text(m.get("device")));
    s.os = s.os.take().or_else(|| text(m.get("os")));
}

/// Parse `<prefix>.json` (and optionally the side metadata).
pub fn parse_session(json: &str, metadata: Option<&str>) -> Result<Session> {
    let v: Value = serde_json::from_str(json)?;
    let start_ms = ts(v.get("startTime")).ok_or("session JSON without startTime")?;
    let settings = v.get("settings").cloned().unwrap_or(Value::Null);
    let mut s = Session {
        uuid: st(&v, "uuid").ok_or("session JSON without uuid")?,
        kind: st(&v, "type").unwrap_or_else(|| "live".into()),
        display_name: st(&v, "session").unwrap_or_default(),
        custom_name: st(&v, "customName"),
        session_number: v.get("sessionNumber").and_then(Value::as_i64),
        start_ms, end_ms: ts(v.get("endTime")),
        observer: st(&v, "observerName"),
        lat: num(&v, "latitude"), lon: num(&v, "longitude"), alt: num(&v, "altitude"),
        location_name: st(&v, "locationName"),
        window_s: num(&settings, "windowDuration").unwrap_or(3.0),
        clip_context_s: num(&settings, "clipContextSeconds").unwrap_or(0.0),
        confidence_threshold: num(&settings, "confidenceThreshold"),
        recording_mode: st(&settings, "recordingMode"),
        ..Default::default()
    };
    if let Some(m) = v.get("meta") { apply_metadata(&mut s, m); }
    if let Some(m) = metadata.and_then(|t| serde_json::from_str::<Value>(t).ok()) { apply_metadata(&mut s, &m); }
    for d in v.get("detections").and_then(Value::as_array).into_iter().flatten() {
        let Some(t) = ts(d.get("timestamp")) else { continue };
        s.detections.push(SessionDet {
            timestamp_ms: t,
            begin_s: num(d, "beginTimeSec").unwrap_or((t - start_ms) as f64 / 1000.0),
            scientific: st(d, "scientificName").unwrap_or_default(),
            common: st(d, "commonName").unwrap_or_default(),
            confidence: num(d, "confidence").unwrap_or(0.0),
            lat: num(d, "latitude"), lon: num(d, "longitude"), alt: num(d, "altitude"),
            review: st(d, "reviewStatus").unwrap_or_else(|| "unreviewed".into()),
            note: st(d, "note"),
            source: st(d, "source").unwrap_or_else(|| "auto".into()),
        });
    }
    if let Some(cycles) = v.get("aru").and_then(|a| a.get("cycles")).and_then(Value::as_array) {
        for c in cycles {
            let Some(start) = ts(c.get("actualStart")).or_else(|| ts(c.get("plannedStart"))) else { continue };
            s.aru_cycles.push(AruCycle {
                index: c.get("index").and_then(Value::as_i64).unwrap_or(s.aru_cycles.len() as i64),
                start_ms: start, end_ms: ts(c.get("actualEnd")).or_else(|| ts(c.get("plannedEnd"))),
            });
        }
    }
    Ok(s)
}

/// Phone clock at the session start: the export prefix carries the start in the phone's local time
/// (`BirdNET_Live_2026-05-01_07-00-00…`), the JSON the same instant in UTC. Minutes ahead of UTC,
/// rounded to 15 min; None when the name has no time or the difference is no time zone.
pub fn local_offset_min(prefix: &str, start_ms: i64) -> Option<i32> {
    let t = prefix.strip_prefix("BirdNET_Live_")?.get(..19)?;
    let local = chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%d_%H-%M-%S").ok()?;
    let diff_min = (local.and_utc().timestamp_millis() - start_ms) as f64 / 60_000.0;
    let rounded = (diff_min / 15.0).round() as i32 * 15;
    ((diff_min - rounded as f64).abs() < 2.0 && rounded.abs() <= 14 * 60).then_some(rounded)
}

// ── Audio files of a bundle ──────────────────────────────────────────────

/// Same rule as the app's `_sanitizeFilename` (clip names carry the localized common name).
fn sanitize(input: &str) -> String {
    let mut s: String = input.chars().map(|c| if "<>:\"/\\|?*".contains(c) { '_' } else { c }).collect();
    s = s.split_whitespace().collect::<Vec<_>>().join("_");
    while s.contains("__") { s = s.replace("__", "_"); }
    s.trim_matches('_').to_string()
}

#[derive(Debug, Clone, PartialEq)]
pub enum AudioRole {
    Full,
    /// Sequence number and species part of the name.
    Clip(u32, String),
    Cycle(i64),
}

/// Role of a ZIP entry that is an audio file of the session `prefix`.
pub fn audio_role(prefix: &str, entry: &str) -> Option<AudioRole> {
    let (stem, ext) = entry.rsplit_once('.')?;
    if !AUDIO_EXT.contains(&ext.to_ascii_lowercase().as_str()) || entry.starts_with("memos/") { return None; }
    if let Some(rest) = stem.strip_prefix("aru_cycles/").and_then(|s| s.strip_prefix(prefix)).and_then(|s| s.strip_prefix("_cycle_")) {
        return rest.parse().ok().map(AudioRole::Cycle);
    }
    if stem == prefix { return Some(AudioRole::Full); }
    let rest = stem.strip_prefix(prefix)?.strip_prefix("_clip_")?;
    let (n, species) = rest.split_once('_').unwrap_or((rest, ""));
    n.parse().ok().map(|n| AudioRole::Clip(n, species.to_string()))
}

/// One recording to create: an audio entry of the bundle, its start and the detections in it.
#[derive(Debug, Clone, PartialEq)]
pub struct PlannedRec {
    pub entry: String,
    pub role: AudioRole,
    /// None: a clip whose detection is not known.
    pub start_ms: Option<i64>,
    /// (index into session.detections, t0, t1) in seconds of this file.
    pub dets: Vec<(usize, f64, f64)>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Plan { pub recs: Vec<PlannedRec>, pub unplaced: usize }

/// Place the session's detections in its audio files.
/// - whole recording: at `beginTimeSec`, one analysis window long;
/// - clips: one window per clip after the clip padding; clips and detections of a species are paired
///   in order if there are equally many, else left unpaired (the export does not name the detection);
/// - ARU cycles: by timestamp within the cycle.
pub fn plan(s: &Session, prefix: &str, entries: &[String]) -> Plan {
    let mut out = Plan::default();
    let mut audio: Vec<(String, AudioRole)> = entries.iter().filter_map(|e| audio_role(prefix, e).map(|r| (e.clone(), r))).collect();
    audio.sort_by(|a, b| match (&a.1, &b.1) {
        (AudioRole::Clip(x, _), AudioRole::Clip(y, _)) => x.cmp(y),
        _ => a.0.cmp(&b.0),
    });
    let w = s.window_s.max(0.1);
    let placeable: Vec<usize> = (0..s.detections.len()).filter(|&i| s.detections[i].source != "manualGlobal").collect();
    let mut placed = vec![false; s.detections.len()];
    let clips_of = audio.iter().fold(HashMap::<String, usize>::new(), |mut m, (_, r)| {
        if let AudioRole::Clip(_, sp) = r { *m.entry(sp.clone()).or_default() += 1; }
        m
    });
    // A clip name carries the detection's localized common (or scientific) name: detections by both.
    let mut by_name: HashMap<String, Vec<usize>> = HashMap::new();
    if !clips_of.is_empty() {
        for &i in &placeable {
            let (common, scientific) = (sanitize(&s.detections[i].common), sanitize(&s.detections[i].scientific));
            if scientific != common { by_name.entry(scientific).or_default().push(i); }
            by_name.entry(common).or_default().push(i);
        }
    }
    let mut nth: HashMap<String, usize> = HashMap::new();
    for (entry, role) in audio {
        let mut rec = PlannedRec { entry, role: role.clone(), start_ms: Some(s.start_ms), dets: Vec::new() };
        match &role {
            AudioRole::Full => {
                for &i in &placeable {
                    let d = &s.detections[i];
                    rec.dets.push((i, d.begin_s, d.begin_s + w));
                    placed[i] = true;
                }
            }
            AudioRole::Clip(_, species) => {
                // Only detections with a clip have one, and the export does not say which. As many clips
                // as detections of the species: they pair in order. Otherwise any pairing is a guess.
                let cand: &[usize] = if species.is_empty() { &placeable } else { by_name.get(species).map_or(&[], Vec::as_slice) };
                let k = *nth.entry(species.clone()).and_modify(|n| *n += 1).or_insert(0usize);
                if clips_of.get(species) == Some(&cand.len()) && !placed[cand[k]] {
                    let i = cand[k];
                    let ctx = s.clip_context_s.max(0.0);
                    rec.start_ms = Some(s.detections[i].timestamp_ms - (ctx * 1000.0) as i64);
                    rec.dets.push((i, ctx, ctx + w));
                    placed[i] = true;
                } else {
                    rec.start_ms = None;
                }
            }
            AudioRole::Cycle(idx) => {
                if let Some(c) = s.aru_cycles.iter().find(|c| c.index == *idx) {
                    rec.start_ms = Some(c.start_ms);
                    for &i in &placeable {
                        let d = &s.detections[i];
                        if d.timestamp_ms >= c.start_ms && c.end_ms.is_none_or(|e| d.timestamp_ms <= e) && !placed[i] {
                            let t0 = (d.timestamp_ms - c.start_ms) as f64 / 1000.0;
                            rec.dets.push((i, t0, t0 + w));
                            placed[i] = true;
                        }
                    }
                }
            }
        }
        out.recs.push(rec);
    }
    out.unplaced = placeable.iter().filter(|&&i| !placed[i]).count();
    out
}

// ── Import ───────────────────────────────────────────────────────────────

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub sessions: usize,
    pub already_known: usize,
    /// Sessions uploaded without audio (only data): nothing to listen to, not imported.
    pub without_audio: Vec<String>,
    pub failed: Vec<(String, String)>,
    pub recordings: usize,
    pub detections: usize,
    /// Detections that could not be placed in an audio file.
    pub unplaced: usize,
    pub confirmed: usize,
    pub rejected: usize,
    pub tracks: usize,
    pub devices: usize,
    pub older_copies: usize,
    pub run_ids: Vec<i64>,
}

fn known_session(cat: &Catalog, uuid: &str) -> Result<bool> {
    Ok(cat.conn.query_row("SELECT 1 FROM meta WHERE key = 'bnl:session' AND value = ?1 LIMIT 1", [uuid], |_| Ok(())).optional()?.is_some())
}

fn ensure_device(cat: &Catalog, code: &str, reg: Option<&Registration>) -> Result<i64> {
    let name = match reg.and_then(|r| r.participant.as_deref()) {
        Some(p) => format!("BirdNET Live {code} ({p})"),
        None => format!("BirdNET Live {code}"),
    };
    // A participant that turns up later renames the device row of the same code.
    let existing: Option<i64> = cat.conn.query_row("SELECT id FROM device WHERE serial = ?1 AND model = 'BirdNET Live'", [code], |r| r.get(0)).optional()?;
    if let Some(id) = existing {
        if reg.and_then(|r| r.participant.as_deref()).is_some() { cat.conn.execute("UPDATE OR IGNORE device SET name = ?2 WHERE id = ?1", params![id, name])?; }
        return Ok(id);
    }
    let notes = reg.map(|r| serde_json::to_string(r).unwrap_or_default());
    cat.conn.execute("INSERT OR IGNORE INTO device(uid, name, model, serial, notes) VALUES (?1, ?2, 'BirdNET Live', ?3, ?4)",
        params![new_uid(), name, code, notes])?;
    Ok(cat.conn.query_row("SELECT id FROM device WHERE name = ?1", [&name], |r| r.get(0))?)
}

fn run_spec(s: &Session) -> RunSpec {
    let params = serde_json::json!({
        "source": "birdnet-live", "windowS": s.window_s, "confidenceThreshold": s.confidence_threshold,
    });
    RunSpec {
        kind: "imported".into(),
        model: s.model.clone().unwrap_or_else(|| "BirdNET Live".into()),
        model_version: s.model_version.clone(),
        params_json: params.to_string(),
    }
}

/// Largest JSON/GPX read from a ZIP (unpacked).
const MAX_TEXT: u64 = 64 << 20;

/// Most audio unpacked from a ZIP of `zip_len` bytes: audio hardly compresses, a "ZIP bomb" does.
fn audio_budget(zip_len: u64) -> u64 { (zip_len.saturating_mul(20)).saturating_add(64 << 20) }

/// Unpack `names` of `zip` below `dest`, at most `budget` bytes in total. Entry names are checked:
/// no absolute paths or `..` (a ZIP from a shared folder is untrusted).
fn unpack(zip: &mut zip::ZipArchive<std::fs::File>, names: &[String], dest: &Path, mut budget: u64) -> Result<()> {
    for n in names {
        let rel = Path::new(n);
        if n.contains('\\') || rel.is_absolute() || rel.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
            return Err(format!("unsafe path in ZIP: {n}").into());
        }
        let mut f = zip.by_name(n)?;
        let out = dest.join(rel);
        if let Some(p) = out.parent() { std::fs::create_dir_all(p)?; }
        let tmp = out.with_extension("part");
        let mut w = std::fs::File::create(&tmp)?;
        let copied = std::io::copy(&mut f.by_ref().take(budget + 1), &mut w);
        drop(w);
        match copied {
            Ok(k) if k <= budget => budget -= k,
            r => {
                let _ = std::fs::remove_file(&tmp);
                r?;
                return Err(format!("{n}: too much audio for the size of the ZIP").into());
            }
        }
        std::fs::rename(&tmp, &out)?;
    }
    Ok(())
}

fn read_entry(zip: &mut zip::ZipArchive<std::fs::File>, name: &str) -> Option<String> {
    let mut s = String::new();
    zip.by_name(name).ok()?.take(MAX_TEXT + 1).read_to_string(&mut s).ok()?;
    (s.len() as u64 <= MAX_TEXT).then_some(s)
}

/// Import the sessions of `source` (a BirdNET Live upload folder or any folder with session ZIPs).
/// Audio goes to `<managed_dir>/<device>/<session>/`, registered as managed root `root_name`.
/// `kind`: how the folder got here (a folder you chose, an online mirror, phone uploads); recorded as
/// the source of the imported sessions.
pub fn import_source(cat: &mut Catalog, source: &Path, managed_dir: &Path, root_name: &str, machine: &str, kind: crate::sources::Kind) -> Result<ImportReport> {
    let scanned = scan_source(source)?;
    let mut rep = ImportReport { older_copies: scanned.older_copies, failed: scanned.skipped, ..Default::default() };
    let regs: HashMap<&str, &Registration> = scanned.registrations.iter().map(|r| (r.device_code.as_str(), r)).collect();
    std::fs::create_dir_all(managed_dir)?;
    let root_id = cat.add_root(root_name, "managed", machine, &managed_dir.to_string_lossy())?;
    let source_id = crate::sources::ensure(&cat.conn, root_id, kind, "birdnet-live", root_name,
        Some(&serde_json::json!({ "path": source.to_string_lossy() })))?;
    let mut devices = HashSet::new();
    let mut runs = Vec::new();
    let run_key = new_uid();
    for b in &scanned.bundles {
        let before = rep.clone();
        match import_bundle(cat, source, managed_dir, (root_id, source_id, &run_key), b, &regs, &mut rep) {
            Ok(Some((dev, run))) => { devices.extend(dev); if !runs.contains(&run) { runs.push(run); } }
            Ok(None) => {}
            // nothing of it was stored: its counts do not stand
            Err(e) => { rep = before; rep.failed.push((b.rel_path.clone(), e.to_string())); }
        }
    }
    rep.devices = devices.len();
    rep.run_ids = runs;
    crate::sources::mark_run(cat, source_id, rep.failed.first().map(|(f, e)| format!("{f}: {e}")).as_deref())?;
    Ok(rep)
}

fn import_bundle(cat: &mut Catalog, source: &Path, managed_dir: &Path, (root_id, source_id, run_key): (i64, i64, &str), b: &Bundle,
                 regs: &HashMap<&str, &Registration>, rep: &mut ImportReport) -> Result<Option<(Option<i64>, i64)>> {
    let mut zip = zip::ZipArchive::new(std::fs::File::open(source.join(&b.rel_path))?)?;
    let names: Vec<String> = zip.file_names().filter_map(|n| n.ok().map(|c| c.to_string())).collect();
    let json_name = names.iter().find(|n| !n.contains('/') && n.starts_with("BirdNET_Live_") && n.ends_with(".json") && !n.ends_with(".metadata.json"))
        .cloned().ok_or("no session JSON in the ZIP")?;
    let prefix = json_name.trim_end_matches(".json").to_string();
    let json = read_entry(&mut zip, &json_name).ok_or("session JSON unreadable")?;
    let meta = read_entry(&mut zip, &format!("{prefix}.metadata.json"));
    let track: Vec<crate::geo::TrackPoint> = read_entry(&mut zip, &format!("{prefix}.gpx"))
        .and_then(|g| crate::geo::parse_gpx(&g).ok()).map(|(p, _, _)| p).unwrap_or_default();
    let s = parse_session(&json, meta.as_deref())?;
    if known_session(cat, &s.uuid)? {
        // Same session from another source (online folder and phone): one copy, both origins.
        let ids: Vec<i64> = cat.conn.prepare("SELECT recording_id FROM meta WHERE key = 'bnl:session' AND value = ?1")?
            .query_map([&s.uuid], |r| r.get(0))?.collect::<std::result::Result<_, _>>()?;
        crate::sources::attach_recordings(&cat.conn, source_id, run_key, &b.rel_path, &ids)?;
        rep.already_known += 1;
        return Ok(None);
    }
    let plan = plan(&s, &prefix, &names);
    if plan.recs.is_empty() { rep.without_audio.push(b.rel_path.clone()); return Ok(None); }

    let code = b.device_code.clone().unwrap_or_else(|| "unknown".into());
    if prefix.contains('\\') { return Err(format!("unsafe path in ZIP: {json_name}").into()); }
    let mut rel_dir = format!("{code}/{prefix}");
    // Another session of the same name has its audio there: never overwrite what recordings point at.
    let taken: bool = cat.conn.query_row("SELECT EXISTS (SELECT 1 FROM asset WHERE root_id = ?1 AND substr(rel_path, 1, length(?2)) = ?2)",
        params![root_id, format!("{rel_dir}/")], |r| r.get(0))?;
    if taken { rel_dir = format!("{rel_dir} {}", new_uid()); }
    let names: Vec<String> = plan.recs.iter().map(|r| r.entry.clone()).collect();
    unpack(&mut zip, &names, &managed_dir.join(&rel_dir), audio_budget(b.size))?;
    let device_id = b.device_code.as_deref().map(|c| ensure_device(cat, c, regs.get(c).copied())).transpose()?;
    let run_id = crate::runs::ensure_run(cat, &run_spec(&s))?;
    let offset = local_offset_min(&prefix, s.start_ms);
    let clock_label = offset.map(|o| crate::clock::Clock::Fixed(o).label());
    let participant = b.device_code.as_deref().and_then(|c| regs.get(c)).and_then(|r| r.participant.clone());

    let tx = cat.conn.transaction()?;
    tx.execute("INSERT INTO import_batch(uid, created_at, root_id, source, pattern, run_key) VALUES (?1, ?2, ?3, 'birdnet-live', ?4, ?5)",
        params![new_uid(), now_ms(), root_id, b.rel_path, run_key])?;
    let import_id = tx.last_insert_rowid();
    let mut session_meta: Vec<(&str, String)> = vec![("bnl:session", s.uuid.clone()), ("bnl:type", s.kind.clone()), ("bnl:bundle", b.rel_path.clone())];
    for (k, v) in [("bnl:name", s.custom_name.clone()), ("bnl:observer", s.observer.clone()), ("bnl:participant", participant.clone()),
                   ("bnl:location", s.location_name.clone()), ("bnl:model", s.model.clone()), ("bnl:app", s.app_version.clone()),
                   ("bnl:phone", s.device.clone()), ("bnl:os", s.os.clone()), ("bnl:number", s.session_number.map(|n| n.to_string()))] {
        if let Some(v) = v { session_meta.push((k, v)); }
    }
    let mut labels: Vec<(i64, crate::labels::LabelRow)> = Vec::new();
    for r in &plan.recs {
        let rel = format!("{rel_dir}/{}", r.entry);
        let abs = managed_dir.join(&rel);
        let m = std::fs::metadata(&abs)?;
        tx.execute("INSERT OR IGNORE INTO asset(uid, root_id, rel_path, size, mtime, import_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![new_uid(), root_id, rel, m.len() as i64, mtime_ms(&m), import_id])?;
        let asset_id: i64 = tx.query_row("SELECT id FROM asset WHERE root_id = ?1 AND rel_path = ?2", params![root_id, rel], |x| x.get(0))?;
        // Position: the first detection's fix in the file, else the session's.
        let pos = r.dets.iter().map(|d| &s.detections[d.0]).find(|d| d.lat.is_some() && d.lon.is_some())
            .map(|d| (d.lat, d.lon, d.alt))
            .unwrap_or(if s.lat.is_some() && s.lon.is_some() { (s.lat, s.lon, s.alt) } else { (None, None, None) });
        let info = crate::header::read_info(&abs).ok();
        tx.execute(
            "INSERT INTO recording(uid, asset_id, source, start_ms, local_offset_min, tz, device_id, lat, lon, alt, pos_origin,
                                   duration_s, sample_rate, channels)
             VALUES (?1, ?2, 'file', ?3, ?11, ?12, ?4, ?5, ?6, ?7, CASE WHEN ?5 IS NULL THEN NULL ELSE 'header' END, ?8, ?9, ?10)",
            params![new_uid(), asset_id, r.start_ms, device_id, pos.0, pos.1, pos.2,
                info.as_ref().and_then(|i| i.duration_s), info.as_ref().and_then(|i| i.sample_rate), info.as_ref().and_then(|i| i.channels), offset.unwrap_or(0), clock_label.as_deref().unwrap_or("UTC")])?;
        let rec_id = tx.last_insert_rowid();
        {
            let mut ins_meta = tx.prepare_cached("INSERT OR REPLACE INTO meta(recording_id, key, value, origin) VALUES (?1, ?2, ?3, ?4)")?;
            for (k, v) in &session_meta { ins_meta.execute(params![rec_id, k, v, META_ORIGIN])?; }
            let mut ins_det = tx.prepare_cached(
                "INSERT INTO detection(run_id, recording_id, t0, t1, f0, f1, class, score, review, lat, lon, alt, t_ms)
                 VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11)")?;
            tx.execute("DELETE FROM detection WHERE run_id = ?1 AND recording_id = ?2", params![run_id, rec_id])?;
            for &(i, t0, t1) in &r.dets {
                let d = &s.detections[i];
                let review = (d.review == "rejected").then_some("rejected");
                // The phone's fix at the detection, else the survey track at its time (track points at most 10 min apart).
                let (lat, lon, alt) = match (d.lat, d.lon) {
                    (Some(la), Some(lo)) => (Some(la), Some(lo), d.alt),
                    _ => crate::geo::position_at(&track, d.timestamp_ms, 600_000).map_or((None, None, None), |p| (Some(p.lat), Some(p.lon), p.alt)),
                };
                ins_det.execute(params![run_id, rec_id, t0, t1, d.scientific, d.confidence, review, lat, lon, alt, d.timestamp_ms])?;
                let det_id = tx.last_insert_rowid();
                rep.detections += 1;
                match d.review.as_str() {
                    "rejected" => rep.rejected += 1,
                    "confirmed" => {
                        rep.confirmed += 1;
                        labels.push((rec_id, confirmed_label(d, t0, t1, det_id, run_id, participant.as_deref().or(s.observer.as_deref()))));
                    }
                    _ => {}
                }
            }
            tx.execute("INSERT OR IGNORE INTO run_coverage(run_id, recording_id) VALUES (?1, ?2)", params![run_id, rec_id])?;
        }
        rep.recordings += 1;
    }
    tx.execute("UPDATE import_batch SET n_assets = ?1 WHERE id = ?2", params![plan.recs.len() as i64, import_id])?;
    crate::sources::attach_batch(&tx, source_id, import_id)?;
    // Labels and track with the recordings, all or nothing: a session that is stored is not imported again.
    if !labels.is_empty() { crate::labels::add_in(&tx, "own", "Mine", &labels)?; }
    // Survey track (GPX) → catalog track of this device.
    if !track.is_empty() {
        crate::geo::save_track_in(&tx, &prefix, Some(&b.rel_path), device_id, &track)?;
        rep.tracks += 1;
    }
    tx.commit()?;
    rep.unplaced += plan.unplaced;
    rep.sessions += 1;
    Ok(Some((device_id, run_id)))
}

/// Own label for a detection confirmed in the app (same shape as an accepted Review label).
fn confirmed_label(d: &SessionDet, t0: f64, t1: f64, det_id: i64, run_id: i64, author: Option<&str>) -> crate::labels::LabelRow {
    let uid = format!("bnl-{}", new_uid());
    let mut l = serde_json::json!({
        "id": uid, "start": t0, "end": t1, "fullBand": true,
        "label": if d.common.is_empty() { &d.scientific } else { &d.common }, "scientificName": d.scientific, "confidence": d.confidence,
        "origin": "manual", "setId": "own", "layer": "default", "readonly": false,
        "author": author.unwrap_or(""), "createdAt": chrono::Utc::now().to_rfc3339(),
        "adoptedFrom": { "id": format!("det:{det_id}"), "origin": "BirdNET Live", "review": "confirmed in BirdNET Live" },
    });
    if let Some(n) = &d.note { l["comment"] = Value::String(n.clone()); }
    crate::labels::LabelRow {
        uid, t0, t1, f0: None, f1: None, class: d.scientific.clone(), polarity: "present".into(), source: "accepted".into(),
        layer: Some("default".into()), annotator: author.map(String::from), run_id: Some(run_id), detection_id: Some(det_id),
        extra_json: l.to_string(),
    }
}

/// Name (and folder below `BirdNET Live/`) for the sessions of `source`: its folder name; with a suffix
/// when another folder of that name was imported before. The same folder keeps its name.
pub fn source_name(cat: &Catalog, source: &Path) -> Result<String> {
    let base = source.file_name().map_or_else(|| "import".into(), |n| n.to_string_lossy().to_string());
    let rows: Vec<(String, Option<String>)> = cat.conn.prepare(
        "SELECT r.name, json_extract(s.config_json, '$.path') FROM root r LEFT JOIN source s ON s.root_id = r.id WHERE r.name LIKE 'BirdNET Live: %'")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
    let name_of = |root: &str| root["BirdNET Live: ".len()..].to_string();
    if let Some((r, _)) = rows.iter().find(|(r, p)| r != crate::sources::PHONES_ROOT && p.as_deref().is_some_and(|p| Path::new(p) == source)) {
        return Ok(name_of(r));
    }
    // A root without a recorded folder (older catalogs) counts as this one.
    let free = |n: &str| !n.eq_ignore_ascii_case("phone uploads")
        && !rows.iter().any(|(r, p)| p.is_some() && name_of(r).to_lowercase() == n.to_lowercase());
    if free(&base) { return Ok(base); }
    Ok((2..).map(|i| format!("{base} ({i})")).find(|n| free(n)).unwrap())
}

/// Where Lite unpacks the audio of a source: `<project>/BirdNET Live/<source folder name>`.
pub fn default_managed_dir(project_root: &Path, source: &Path) -> PathBuf {
    let name = source.file_name().map_or_else(|| "import".into(), |n| n.to_string_lossy().to_string());
    project_root.join("BirdNET Live").join(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    const JSON: &str = r#"{
      "session": "Morning walk", "uuid": "u-1", "type": "survey", "sessionNumber": 4,
      "startTime": "2026-05-01T05:00:00.000Z", "endTime": "2026-05-01T05:30:00.000Z",
      "observerName": "Ana", "latitude": 50.8, "longitude": 12.9,
      "settings": {"windowDuration": 3, "clipContextSeconds": 2, "confidenceThreshold": 25, "recordingMode": "detections"},
      "meta": {"app": {"version": "1.3.1"}, "audioModel": {"name": "BirdNET+ V3.0", "version": "3.0"}},
      "detections": [
        {"timestamp": "2026-05-01T05:01:00.000Z", "beginTimeSec": 60.0, "commonName": "Eurasian Blackbird", "scientificName": "Turdus merula",
         "confidence": 0.91, "latitude": 50.81, "longitude": 12.91, "reviewStatus": "confirmed", "note": "singing"},
        {"timestamp": "2026-05-01T05:02:00.000Z", "beginTimeSec": 120.0, "commonName": "European Robin", "scientificName": "Erithacus rubecula",
         "confidence": 0.4, "reviewStatus": "rejected"},
        {"timestamp": "2026-05-01T05:03:00.000Z", "beginTimeSec": 180.0, "commonName": "Eurasian Blackbird", "scientificName": "Turdus merula",
         "confidence": 0.7, "reviewStatus": "unreviewed"}
      ]
    }"#;
    const P: &str = "BirdNET_Live_2026-05-01_07-00-00_#4";

    #[test]
    fn zip_names() {
        assert_eq!(classify_zip("1a2b3c4d/BirdNET_Live_2026-05-01_07-00-00_#4.zip"), Some((Some("1a2b3c4d".into()), "BirdNET_Live_2026-05-01_07-00-00_#4".into())));
        assert_eq!(classify_zip("1a2b3c4d__BirdNET_Live_x (2).zip"), Some((Some("1a2b3c4d".into()), "BirdNET_Live_x".into())));
        assert_eq!(classify_zip("BirdNET_Live_x.zip"), Some((None, "BirdNET_Live_x".into())));
        assert_eq!(classify_zip("1a2b3c4d/other.zip"), None);
        assert_eq!(classify_zip("1a2b3c4d/BirdNET_Live_x.json"), None);
    }

    #[test]
    fn session_json() {
        let s = parse_session(JSON, None).unwrap();
        assert_eq!((s.uuid.as_str(), s.kind.as_str(), s.session_number), ("u-1", "survey", Some(4)));
        assert_eq!((s.window_s, s.clip_context_s), (3.0, 2.0));
        assert_eq!((s.model.as_deref(), s.model_version.as_deref(), s.app_version.as_deref()), (Some("BirdNET+ V3.0"), Some("3.0"), Some("1.3.1")));
        assert_eq!(s.detections.len(), 3);
        assert_eq!(s.detections[0].review, "confirmed");
        assert_eq!(s.detections[1].timestamp_ms - s.start_ms, 120_000);
    }

    #[test]
    fn roles() {
        assert_eq!(audio_role(P, &format!("{P}.flac")), Some(AudioRole::Full));
        assert_eq!(audio_role(P, &format!("{P}_clip_002_European_Robin.wav")), Some(AudioRole::Clip(2, "European_Robin".into())));
        assert_eq!(audio_role(P, &format!("aru_cycles/{P}_cycle_007.flac")), Some(AudioRole::Cycle(7)));
        assert_eq!(audio_role(P, "memos/a.m4a"), None);
        assert_eq!(audio_role(P, &format!("{P}.json")), None);
    }

    #[test]
    fn plan_full_recording() {
        let s = parse_session(JSON, None).unwrap();
        let p = plan(&s, P, &[format!("{P}.flac"), format!("{P}.json")]);
        assert_eq!(p.recs.len(), 1);
        assert_eq!(p.recs[0].dets, vec![(0, 60.0, 63.0), (1, 120.0, 123.0), (2, 180.0, 183.0)]);
        assert_eq!(p.unplaced, 0);
    }

    #[test]
    fn plan_clips_pair_by_species_in_order() {
        let s = parse_session(JSON, None).unwrap();
        // the robin has no clip (e.g. clips dropped below a threshold): blackbird clips go to detections 0 and 2
        let p = plan(&s, P, &[format!("{P}_clip_002_Eurasian_Blackbird.flac"), format!("{P}_clip_001_Eurasian_Blackbird.flac")]);
        assert_eq!(p.recs.len(), 2);
        assert_eq!(p.recs[0].entry, format!("{P}_clip_001_Eurasian_Blackbird.flac"));
        assert_eq!(p.recs[0].dets, vec![(0, 2.0, 5.0)]);
        assert_eq!(p.recs[0].start_ms, Some(s.detections[0].timestamp_ms - 2000));
        assert_eq!(p.recs[1].dets, vec![(2, 2.0, 5.0)]);
        assert_eq!(p.unplaced, 1);
        // one clip for two blackbirds: which one is unknown, so neither is claimed
        let p = plan(&s, P, &[format!("{P}_clip_001_Eurasian_Blackbird.flac")]);
        assert_eq!((p.recs[0].dets.len(), p.recs[0].start_ms, p.unplaced), (0, None, 3));
    }

    #[test]
    fn plan_clips_by_either_name() {
        let d = |common: &str, scientific: &str| SessionDet { common: common.into(), scientific: scientific.into(), ..Default::default() };
        // "Merle" is the common name of one and (oddly) the scientific name of another: both are candidates, in order.
        let s = Session { window_s: 3.0, detections: vec![d("Merle", "Turdus merula"), d("X", "Merle"), d("Same", "Same")], ..Default::default() };
        let names = |v: &[&str]| v.iter().map(|n| format!("p_clip_{n}.wav")).collect::<Vec<_>>();
        let of = |p: &Plan| p.recs.iter().map(|r| r.dets.iter().map(|d| d.0).collect::<Vec<_>>()).collect::<Vec<_>>();
        assert_eq!(of(&plan(&s, "p", &names(&["001_Merle", "002_Merle"]))), vec![vec![0], vec![1]]);
        assert_eq!(of(&plan(&s, "p", &names(&["001_Turdus_merula", "002_Same"]))), vec![vec![0], vec![2]], "one detection per name, once");
        assert_eq!(of(&plan(&s, "p", &names(&["001_Other", "002_Merle"]))), vec![Vec::<usize>::new(), vec![]], "unknown name; too few clips");
        assert_eq!(of(&plan(&s, "p", &names(&["001", "002", "003"]))), vec![vec![0], vec![1], vec![2]], "no name: all of them");
    }

    /// The import holds the catalog while it plans: clips × detections would be minutes here.
    #[test]
    fn plan_of_a_long_session_is_quick() {
        let n = 20_000;
        let det = SessionDet { common: "Common  Chiffchaff".into(), scientific: "Phylloscopus collybita".into(), ..Default::default() };
        let s = Session { window_s: 3.0, detections: vec![det; n], ..Default::default() };
        let names: Vec<String> = (0..n).map(|i| format!("p_clip_{i}_Common_Chiffchaff.wav")).collect();
        let t = std::time::Instant::now();
        let p = plan(&s, "p", &names);
        assert_eq!((p.recs.len(), p.unplaced), (n, 0));
        assert!(t.elapsed().as_secs() < 10, "{:?}", t.elapsed());
    }

    #[test]
    fn an_oversized_registration_is_reported_and_skipped() {
        let src = src_dir("bigreg");
        std::fs::create_dir_all(src.join(REGISTRATION_FOLDER)).unwrap();
        let reg = |pad: usize| format!(r#"{{"participant":"A","x":"{}"}}"#, "x".repeat(pad));
        let over = MAX_REGISTRATION as usize;
        std::fs::write(src.join(REGISTRATION_FOLDER).join("1a2b3c4d.json"), reg(over)).unwrap();
        std::fs::write(src.join(format!("{REGISTRATION_FOLDER}{FLAT_SEP}5a2b3c4d.json")), reg(over)).unwrap();
        std::fs::write(src.join(REGISTRATION_FOLDER).join("9a2b3c4d.json"), reg(100)).unwrap();
        write_zip(&src.join(format!("9a2b3c4d__{P}.zip")), &[(&format!("{P}.json"), JSON.as_bytes()), (&format!("{P}.wav"), &wav(200))]);
        let s = scan_source(&src).unwrap();
        assert_eq!(s.registrations.iter().map(|r| r.device_code.as_str()).collect::<Vec<_>>(), ["9a2b3c4d"]);
        let mut cat = Catalog::open_in_memory().unwrap();
        let rep = import_source(&mut cat, &src, &src.parent().unwrap().join("m"), "r", "m", crate::sources::Kind::Folder).unwrap();
        assert_eq!(rep.sessions, 1, "valid sessions still come in");
        let mut failed: Vec<&str> = rep.failed.iter().map(|f| f.0.as_str()).collect();
        failed.sort_unstable();
        assert_eq!(failed, [".birdnet-live/1a2b3c4d.json", ".birdnet-live__5a2b3c4d.json"]);
        let _ = std::fs::remove_dir_all(src.parent().unwrap());
    }

    #[test]
    fn registration_names() {
        assert_eq!(registration_code(".birdnet-live/1a2b3c4d.json"), Some("1a2b3c4d"));
        assert_eq!(registration_code("t1/.birdnet-live/1a2b3c4d.json"), Some("1a2b3c4d"));
        assert_eq!(registration_code(".birdnet-live__1a2b3c4d.json"), Some("1a2b3c4d"));
        assert_eq!(registration_code("1a2b3c4d/settings.json"), None);
        assert_eq!(registration_code(".birdnet-live/notes.txt"), None);
    }

    #[test]
    fn plan_aru_cycles() {
        let mut s = parse_session(JSON, None).unwrap();
        s.aru_cycles = vec![
            AruCycle { index: 0, start_ms: s.start_ms, end_ms: Some(s.start_ms + 90_000) },
            AruCycle { index: 1, start_ms: s.start_ms + 150_000, end_ms: Some(s.start_ms + 200_000) },
        ];
        let p = plan(&s, P, &[format!("aru_cycles/{P}_cycle_000.flac"), format!("aru_cycles/{P}_cycle_001.flac")]);
        assert_eq!(p.recs[0].dets, vec![(0, 60.0, 63.0)]);
        assert_eq!(p.recs[1].start_ms, Some(s.start_ms + 150_000));
        assert_eq!(p.recs[1].dets, vec![(2, 30.0, 33.0)]);
        assert_eq!(p.unplaced, 1);
    }

    #[test]
    fn phone_clock_from_prefix() {
        let start = chrono::DateTime::parse_from_rfc3339("2026-05-01T05:00:00Z").unwrap().timestamp_millis();
        assert_eq!(local_offset_min("BirdNET_Live_2026-05-01_07-00-00_#4_x", start), Some(120));
        assert_eq!(local_offset_min("BirdNET_Live_2026-04-30_23-30-00", start), Some(-330));
        // seconds of difference (export rounded the name) still give the zone
        assert_eq!(local_offset_min("BirdNET_Live_2026-05-01_05-00-01", start), Some(0));
        assert_eq!(local_offset_min("BirdNET_Live_2026-05-01_07-07-00", start), None);
        assert_eq!(local_offset_min("BirdNET_Live_x", start), None);
    }

    #[test]
    fn sanitize_like_the_app() {
        assert_eq!(sanitize("Eurasian  Blackbird"), "Eurasian_Blackbird");
        assert_eq!(sanitize("a/b: c?"), "a_b_c");
    }

    fn wav(secs: u32) -> Vec<u8> {
        let (sr, n) = (8000u32, 8000 * secs);
        let mut v = Vec::new();
        v.extend(b"RIFF"); v.extend((36 + n * 2).to_le_bytes()); v.extend(b"WAVEfmt ");
        v.extend(16u32.to_le_bytes()); v.extend(1u16.to_le_bytes()); v.extend(1u16.to_le_bytes());
        v.extend(sr.to_le_bytes()); v.extend((sr * 2).to_le_bytes()); v.extend(2u16.to_le_bytes()); v.extend(16u16.to_le_bytes());
        v.extend(b"data"); v.extend((n * 2).to_le_bytes()); v.extend(vec![0u8; (n * 2) as usize]);
        v
    }

    fn write_zip(path: &Path, files: &[(&str, &[u8])]) {
        use std::io::Write;
        let mut z = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (n, data) in files {
            z.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn import_upload_folder() {
        let tmp = std::env::temp_dir().join(format!("bnl-test-{}", new_uid()));
        let src = tmp.join("drop");
        std::fs::create_dir_all(src.join("1a2b3c4d")).unwrap();
        std::fs::create_dir_all(src.join(REGISTRATION_FOLDER)).unwrap();
        std::fs::write(src.join(REGISTRATION_FOLDER).join("1a2b3c4d.json"),
            r#"{"deviceId":"1a2b3c4d-0000","deviceCode":"1a2b3c4d","participant":"Team A","platform":"android"}"#).unwrap();
        let gpx = r#"<?xml version="1.0"?><gpx version="1.1"><trk><trkseg>
            <trkpt lat="50.8" lon="12.9"><time>2026-05-01T05:00:00Z</time></trkpt>
            <trkpt lat="50.81" lon="12.91"><time>2026-05-01T05:10:00Z</time></trkpt></trkseg></trk></gpx>"#;
        let audio = wav(200);
        write_zip(&src.join("1a2b3c4d").join(format!("{P}.zip")),
            &[(&format!("{P}.json"), JSON.as_bytes()), (&format!("{P}.wav"), &audio), (&format!("{P}.gpx"), gpx.as_bytes())]);
        // older File Drop copy of the same session and a data-only session
        write_zip(&src.join("1a2b3c4d").join(format!("{P} (2).zip")), &[(&format!("{P}.json"), JSON.as_bytes())]);
        let filetime_old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        std::fs::File::options().write(true).open(src.join("1a2b3c4d").join(format!("{P} (2).zip"))).unwrap().set_modified(filetime_old).unwrap();
        let json2 = JSON.replace("\"u-1\"", "\"u-2\"");
        write_zip(&src.join("1a2b3c4d__BirdNET_Live_2026-05-02_07-00-00.zip"), &[("BirdNET_Live_2026-05-02_07-00-00.json", json2.as_bytes())]);

        let mut cat = Catalog::open_in_memory().unwrap();
        let managed = tmp.join("proj").join("BirdNET Live").join("drop");
        let rep = import_source(&mut cat, &src, &managed, "BirdNET Live: drop", "m", crate::sources::Kind::Folder).unwrap();
        assert_eq!((rep.sessions, rep.recordings, rep.detections, rep.older_copies), (1, 1, 3, 1));
        assert_eq!((rep.confirmed, rep.rejected, rep.tracks, rep.devices), (1, 1, 1, 1));
        assert_eq!(rep.without_audio, vec!["1a2b3c4d__BirdNET_Live_2026-05-02_07-00-00.zip".to_string()]);
        assert!(managed.join("1a2b3c4d").join(P).join(format!("{P}.wav")).is_file());

        let (dur, lat, dev): (f64, f64, String) = cat.conn.query_row(
            "SELECT r.duration_s, r.lat, d.name FROM recording r JOIN device d ON d.id = r.device_id", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((dur.round(), lat, dev.as_str()), (200.0, 50.81, "BirdNET Live 1a2b3c4d (Team A)"));
        let (off, tz): (i64, String) = cat.conn.query_row("SELECT local_offset_min, tz FROM recording", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((off, tz.as_str()), (120, "UTC+02:00"));
        let rejected: i64 = cat.conn.query_row("SELECT COUNT(*) FROM detection WHERE review = 'rejected'", [], |r| r.get(0)).unwrap();
        assert_eq!(rejected, 1);
        let (cls, author, src_kind): (String, String, String) = cat.conn.query_row(
            "SELECT class, annotator, source FROM label WHERE detection_id IS NOT NULL", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((cls.as_str(), author.as_str(), src_kind.as_str()), ("Turdus merula", "Team A", "accepted"));
        let model: String = cat.conn.query_row("SELECT model FROM run", [], |r| r.get(0)).unwrap();
        assert_eq!(model, "BirdNET+ V3.0");

        // Each detection keeps where it was heard: the phone's fix, else the survey track at its time.
        let pos: Vec<(String, f64, f64)> = cat.conn.prepare("SELECT class, lat, lon FROM detection WHERE lat IS NOT NULL ORDER BY t0").unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(pos.len(), 3);
        assert_eq!((pos[0].1, pos[0].2), (50.81, 12.91));
        assert!((pos[2].1 - 50.803).abs() < 1e-9 && (pos[2].2 - 12.903).abs() < 1e-9, "{pos:?}");
        // Map: rejected left out, best first, the confirmed one counts as accepted.
        let m = crate::geo::map_detections(&cat, &crate::query::Filter::default(), 0.0, 100).unwrap();
        assert_eq!((m.total, m.classes.clone()), (2, vec![("Turdus merula".to_string(), 2)]));
        assert_eq!((m.detections[0].score, m.detections[0].review.as_str(), m.detections[0].own_position), (0.91, "accepted", true));
        assert_eq!(m.detections[1].t_ms, Some(1_777_611_780_000));
        // Heatmap: both blackbirds (50.81/12.91 and 50.803/12.903) in one 0.1° cell, none for the rejected robin.
        let g = crate::geo::detection_grid(&cat, &crate::query::Filter::default(), 0.0, None, 0.1).unwrap();
        assert_eq!(g.cells.len(), 1);
        assert_eq!((g.cells[0].detections, g.cells[0].species), (2, 1));
        assert!((g.cells[0].lat - 50.8).abs() < 1e-6 && (g.cells[0].lon - 12.9).abs() < 1e-6, "{:?}", g.cells[0]);
        assert!(crate::geo::detection_grid(&cat, &crate::query::Filter::default(), 0.0, Some("Erithacus rubecula"), 0.1).unwrap().cells.is_empty());

        // second import: nothing new
        let rep2 = import_source(&mut cat, &src, &managed, "BirdNET Live: drop", "m", crate::sources::Kind::Folder).unwrap();
        assert_eq!((rep2.sessions, rep2.already_known), (0, 1));

        // The same session from an online mirror: no second copy, a second origin.
        let mirror = tmp.join("mirror");
        std::fs::create_dir_all(mirror.join("1a2b3c4d")).unwrap();
        std::fs::copy(src.join("1a2b3c4d").join(format!("{P}.zip")), mirror.join("1a2b3c4d").join(format!("{P}.zip"))).unwrap();
        let rep3 = import_source(&mut cat, &mirror, &tmp.join("proj").join("BirdNET Live").join("mirror"), "BirdNET Live: mirror", "m",
            crate::sources::Kind::Webdav).unwrap();
        assert_eq!((rep3.sessions, rep3.already_known), (0, 1));
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM recording").unwrap(), 1);
        let srcs = crate::sources::list(&cat).unwrap();
        let kinds: Vec<(&str, &str, i64)> = srcs.iter().map(|s| (s.kind.as_str(), s.format.as_str(), s.recordings)).collect();
        assert_eq!(kinds, vec![("folder", "birdnet-live", 1), ("webdav", "birdnet-live", 1)]);
        assert_eq!(srcs[0].last_import_recordings, 1);
        assert_eq!(crate::query::last_import(&cat).unwrap().unwrap().source_id, Some(srcs[1].id), "the mirror delivered last");
        assert!(srcs.iter().all(|s| s.last_run_ms.is_some() && s.last_error.is_none()));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn src_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bnl-{tag}-{}", new_uid())).join("drop");
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn pause_failure_and_name_clash() {
        let (src, managed) = (src_dir("clash"), src_dir("clash-m"));
        // Second detection after a pause: 60 s into the audio but 2 min into the session; no longitude on the session.
        let json = JSON.replace("\"beginTimeSec\": 180.0", "\"beginTimeSec\": 120.0").replace(", \"longitude\": 12.9,", ",");
        let a1 = wav(130);
        write_zip(&src.join(format!("{P}.zip")), &[(&format!("{P}.json"), json.as_bytes()), (&format!("{P}.wav"), &a1)]);
        let mut cat = Catalog::open_in_memory().unwrap();
        let go = |cat: &mut Catalog| import_source(cat, &src, &managed, "BirdNET Live: drop", "m", crate::sources::Kind::Folder).unwrap();
        // The label write fails: nothing of the session is stored, so the next import brings all of it.
        cat.conn.execute_batch("CREATE TRIGGER no_label BEFORE INSERT ON label BEGIN SELECT RAISE(ABORT, 'disk full'); END").unwrap();
        let r = go(&mut cat);
        assert_eq!((r.sessions, r.recordings, r.failed.len()), (0, 0, 1));
        cat.conn.execute_batch("DROP TRIGGER no_label").unwrap();
        let r = go(&mut cat);
        assert_eq!((r.sessions, r.confirmed, r.failed.len()), (1, 1, 0));
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM label").unwrap(), 1);
        // Map: the incomplete session position neither shows nor breaks it; the time is the real one.
        let m = crate::geo::map_detections(&cat, &crate::query::Filter::default(), 0.0, 100).unwrap();
        let late = m.detections.iter().find(|d| d.t0 == 120.0).unwrap();
        assert_eq!(late.t_ms, Some(1_777_611_780_000), "heard at 05:03, not at 05:02");
        // Another session with the same file name does not overwrite the first one's audio.
        let a2 = wav(140);
        write_zip(&src.join(format!("{P}.zip")), &[(&format!("{P}.json"), json.replace("\"u-1\"", "\"u-9\"").as_bytes()), (&format!("{P}.wav"), &a2)]);
        assert_eq!(go(&mut cat).sessions, 1);
        assert_eq!(std::fs::read(managed.join("unknown").join(P).join(format!("{P}.wav"))).unwrap().len(), a1.len());
        assert_eq!(crate::count(&cat, "SELECT COUNT(DISTINCT asset_id) FROM recording").unwrap(), 2);
        for d in [&src, &managed] { let _ = std::fs::remove_dir_all(d.parent().unwrap()); }
    }

    #[test]
    fn folders_of_the_same_name_are_different_sources() {
        let cat = Catalog::open_in_memory().unwrap();
        let add = |name: &str, path: &str| {
            let r = cat.add_root(&format!("BirdNET Live: {name}"), "managed", "m", &format!("/p/{name}")).unwrap();
            crate::sources::ensure(&cat.conn, r, crate::sources::Kind::Folder, "birdnet-live", name, Some(&serde_json::json!({ "path": path }))).unwrap();
        };
        add("drop", "/a/drop");
        assert_eq!(source_name(&cat, Path::new("/a/drop")).unwrap(), "drop");
        assert_eq!(source_name(&cat, Path::new("/b/drop")).unwrap(), "drop (2)");
        add("drop (2)", "/b/drop");
        assert_eq!(source_name(&cat, Path::new("/b/drop")).unwrap(), "drop (2)");
        assert_eq!(source_name(&cat, Path::new("/c/Drop")).unwrap(), "Drop (3)");
        assert_eq!(source_name(&cat, Path::new("/c/Phone uploads")).unwrap(), "Phone uploads (2)");
    }

    #[test]
    fn unsafe_zip_entry_is_refused() {
        let tmp = std::env::temp_dir().join(format!("bnl-unsafe-{}", new_uid()));
        std::fs::create_dir_all(&tmp).unwrap();
        let z = tmp.join("a.zip");
        write_zip(&z, &[("../evil.wav", b"x")]);
        let mut a = zip::ZipArchive::new(std::fs::File::open(&z).unwrap()).unwrap();
        assert!(unpack(&mut a, &["../evil.wav".into()], &tmp.join("out"), 1000).is_err());
        assert!(!tmp.join("evil.wav").exists());
        write_zip(&z, &[("a.wav", &[0u8; 5000])]);
        let mut a = zip::ZipArchive::new(std::fs::File::open(&z).unwrap()).unwrap();
        assert!(unpack(&mut a, &["a.wav".into()], &tmp.join("out"), 4999).is_err(), "over the limit");
        assert_eq!(std::fs::read_dir(tmp.join("out")).unwrap().count(), 0, "nothing left behind");
        unpack(&mut a, &["a.wav".into()], &tmp.join("out"), 5000).unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
