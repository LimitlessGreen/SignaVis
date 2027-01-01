// ═══════════════════════════════════════════════════════════════════════
// analysis.rs — analysis over the whole view (pages Analyse, Soundscape, Deliver)
//
// Task kinds besides BirdNET (jobs.rs runs them one after another):
//   measure     measurements of all labels / detections     → call_measure
//   soundscape  acoustic indices, levels, LTSA              → soundscape
//   detect      energy / amplitude detector                 → run + detections
//   template    template matching with one call             → run + detections
//   group, name similar calls together, calls by labels   → run + detections (looks.rs)
//   export      clips, whole or split recordings as WAV    → folder
// The computing is in crate aw-analysis, results are kept by aw-catalog.
// Recordings are worked on in parallel; long ones in passages, so memory
// stays bounded.
// ═══════════════════════════════════════════════════════════════════════

use aw_analysis::{detect, indices, measure, template};
use aw_catalog::analysis::{self as store, Source};
use aw_catalog::{audio, machine_name, query::Filter, runs, Catalog};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::catalog::CatalogState;
use crate::jobs::{JobsState, Progress};

/// Versions of the definitions: raise them when values change, then everything is computed again.
pub const MEASURE_V: i64 = 2;
pub const SOUNDSCAPE_V: i64 = 1;

/// Longer recordings are analysed in passages of this length (s).
const PASSAGE_S: f64 = 600.0;

fn err(e: impl std::fmt::Display) -> String { e.to_string() }
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)?
}

// ── Parameters of the tasks ───────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasureJob {
    pub source: Source,
    /// Calls without a frequency range are measured from here on (Hz).
    #[serde(default)]
    pub floor_hz: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundscapeJob { pub segment_s: f64 }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectJob {
    /// What the detections are called ("Boat", "Call 2–6 kHz").
    pub name: String,
    pub params: detect::Params,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateJob { pub name: String, pub min_score: f64, pub template: template::Template }

/// Queue a task on the recordings of the view.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn analysis_start(
    app: tauri::AppHandle, cat_state: tauri::State<'_, CatalogState>, jobs: tauri::State<'_, JobsState>,
    project_root: String, filter: Filter, label: String, kind: String, params: serde_json::Value,
) -> Result<i64, String> {
    // refuse what the runner could not read
    let json = params.to_string();
    let bad = |e: serde_json::Error| format!("parameters of {kind}: {e}");
    match kind.as_str() {
        "measure" => { serde_json::from_str::<MeasureJob>(&json).map_err(bad)?; }
        "soundscape" => { serde_json::from_str::<SoundscapeJob>(&json).map_err(bad)?; }
        "detect" => { serde_json::from_str::<DetectJob>(&json).map_err(bad)?; }
        "template" => { serde_json::from_str::<TemplateJob>(&json).map_err(bad)?; }
        "group" => { serde_json::from_str::<crate::looks::GroupJob>(&json).map_err(bad)?; }
        "name" => { serde_json::from_str::<crate::looks::NameJob>(&json).map_err(bad)?; }
        "export" => { crate::export::check(serde_json::from_str(&json).map_err(bad)?)?; }
        other => return Err(format!("unknown task {other}")),
    }
    crate::jobs::queue(app, &cat_state, &jobs, project_root, &filter, label, &kind, &json)
}

/// Run one task of these kinds; Ok(false) = cancelled.
pub(crate) fn run(kind: &str, params: &str, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    match kind {
        "measure" => run_measure(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        "soundscape" => run_soundscape(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        "detect" => run_detect(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        "template" => run_template(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        "group" => crate::looks::run_group(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        "name" => crate::looks::run_name(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        "export" => crate::export::run(serde_json::from_str(params).map_err(err)?, cat, ids, p),
        other => Err(format!("unknown task {other}")),
    }
}

// ── Recordings in parallel ────────────────────────────────────────────

fn workers() -> usize { std::thread::available_parallelism().map_or(4, |n| n.get()).saturating_sub(2).clamp(1, 8) }

/// `work` on every recording, several at a time; `keep` stores a result (one at a time, returns what to count).
/// An error of one recording is noted and the task goes on. Ok(false) = cancelled.
pub(crate) fn each<T: Send>(
    cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress,
    work: impl Fn(i64, &Path, &AtomicBool) -> Result<T, String> + Sync,
    mut keep: impl FnMut(&mut Catalog, i64, T) -> Result<usize, String>,
) -> Result<bool, String> {
    let machine = machine_name();
    let cancel = p.cancel.clone();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let (tx, rx) = std::sync::mpsc::sync_channel::<(i64, Option<String>, Result<T, String>)>(workers());
    std::thread::scope(|s| {
        for _ in 0..workers().min(ids.len().max(1)) {
            let (tx, next, work, cancel, machine, cat) = (tx.clone(), &next, &work, &cancel, &machine, cat.clone());
            s.spawn(move || {
                while !cancel.load(Ordering::SeqCst) {
                    let Some(&id) = ids.get(next.fetch_add(1, Ordering::SeqCst)) else { break };
                    let path = cat.lock().map_err(err).and_then(|c| aw_catalog::recording_path(&c, id, machine).map_err(err));
                    let name = path.as_ref().ok().and_then(|p| p.as_ref()?.file_name().map(|n| n.to_string_lossy().into_owned()));
                    let r = path.and_then(|p| p.ok_or("file not located on this computer".to_string())).and_then(|p| {
                        // a broken file must not take the whole task down
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(id, &p, cancel))).unwrap_or_else(|_| Err("analysis failed on this file".into()))
                    });
                    if cancel.load(Ordering::SeqCst) || tx.send((id, name, r)).is_err() { break; }
                }
            });
        }
        drop(tx);
        let mut failed = None;
        for (id, name, r) in rx {
            if failed.is_some() { continue; }
            let kept = (|| -> Result<(), String> {
                let mut c = cat.lock().map_err(err)?;
                match r {
                    Ok(v) => { let n = keep(&mut c, id, v)?; p.found(n); }
                    Err(e) => p.error(&c, id, &e)?,
                }
                p.step(&c, name)
            })();
            if let Err(e) = kept { failed = Some(e); cancel.store(true, Ordering::SeqCst); }
        }
        match failed { Some(e) => Err(e), None => Ok(!cancel.load(Ordering::SeqCst)) }
    })
}

/// Mono passages (start, samples, rate) of a recording: all of it, or one after another with `overlap`
/// seconds more on both sides when it is long.
fn passages(path: &Path, step: f64, overlap: f64, cancel: &AtomicBool, mut f: impl FnMut(f64, f64, &[f32], u32) -> Result<(), String>) -> Result<(), String> {
    let total = audio::duration(path).map_err(err)?;
    if total.is_none_or(|d| d <= step * 1.5) {
        let (x, sr) = audio::read_mono(path, 0.0, f64::INFINITY).map_err(err)?;
        if x.is_empty() { return Err("no audio".into()); }
        return f(0.0, f64::INFINITY, &x, sr);
    }
    let total = total.unwrap_or(0.0);
    let mut t = 0.0;
    while t < total && !cancel.load(Ordering::SeqCst) {
        let from = (t - overlap).max(0.0);
        let (x, sr) = audio::read_mono(path, from, t + step + overlap).map_err(err)?;
        if x.is_empty() { break; }
        f(t, t + step, &x, sr)?;
        t += step;
    }
    Ok(())
}

// ── Measurements ──────────────────────────────────────────────────────

fn run_measure(j: MeasureJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    // the view's calls that have no (or old) values, by recording
    let mut by_rec: std::collections::HashMap<i64, Vec<store::Call>> = Default::default();
    {
        let c = cat.lock().map_err(err)?;
        let want: std::collections::HashSet<i64> = ids.iter().copied().collect();
        for call in store::calls(&c, &Filter::default(), &j.source, MEASURE_V, j.floor_hz, usize::MAX >> 1).map_err(err)?.0 {
            if !call.measured && want.contains(&call.recording_id) { by_rec.entry(call.recording_id).or_default().push(call); }
        }
    }
    let todo: Vec<i64> = ids.iter().copied().filter(|i| by_rec.contains_key(i)).collect();
    p.skip(ids.len() - todo.len());
    store::drop_stale_measures(&mut *cat.lock().map_err(err)?).map_err(err)?;
    each(cat, &todo, p, |id, path, cancel| {
        let calls = &by_rec[&id];
        let mut m = measure::Measurer::default();
        let mut out = Vec::with_capacity(calls.len());
        let whole = audio::duration(path).map_err(err)?.is_none_or(|d| d <= PASSAGE_S * 1.5);
        let all = if whole { Some(audio::read_mono(path, 0.0, f64::INFINITY).map_err(err)?) } else { None };
        for c in calls {
            if cancel.load(Ordering::SeqCst) { return Err("cancelled".into()); }
            let low = store::low_edge(c.f0, c.f1, j.floor_hz);
            let values = match &all {
                Some((x, sr)) => m.measure(x, *sr, &measure::Selection { start: c.t0, end: c.t1, freq_min: low, freq_max: c.f1 }),
                None => {
                    let from = (c.t0 - 6.0).max(0.0);
                    let (x, sr) = audio::read_mono(path, from, c.t1 + 6.0).map_err(err)?;
                    m.measure(&x, sr, &measure::Selection { start: c.t0 - from, end: c.t1 - from, freq_min: low, freq_max: c.f1 }).map(|mut v| {
                        for t in [&mut v.peak_time, &mut v.center_time, &mut v.time5, &mut v.time95] { *t += from; }
                        v
                    })
                }
            };
            out.push((c.item.clone(), store::box_key(c.t0, c.t1, low, c.f1), values.map(|v| rounded(&v))));
        }
        Ok(out)
    }, |c, _, rows| { store::put_measures(c, MEASURE_V, &rows).map_err(err)?; Ok(rows.len()) })
}

/// Values as JSON with as many digits as they are worth.
fn rounded(m: &measure::Measures) -> String {
    let mut v = serde_json::to_value(m).unwrap_or_default();
    if let Some(o) = v.as_object_mut() {
        for (k, x) in o.iter_mut() {
            let d = if k.contains("ime") || k.starts_with("dur") { 1e4 } else if k.ends_with("Db") || k.ends_with("Entropy") { 1e2 } else { 1e1 };
            if let Some(f) = x.as_f64() { *x = serde_json::json!((f * d).round() / d); }
        }
    }
    v.to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Calls { calls: Vec<store::Call>, total: i64 }

/// Calls of the view with their measurements, in time order.
#[tauri::command]
pub async fn analysis_calls(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter, source: Source, floor_hz: f64, limit: usize) -> Result<Calls, String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let c = cat.lock().map_err(err)?;
        let (calls, total) = store::calls(&c, &filter, &source, MEASURE_V, floor_hz, limit.min(200_000)).map_err(err)?;
        Ok(Calls { calls, total })
    }).await
}

#[tauri::command]
pub async fn analysis_activity(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter, source: Source, top: usize) -> Result<store::Activity, String> {
    let cat = state.get(&project_root)?;
    blocking(move || store::activity(&*cat.lock().map_err(err)?, &filter, &source, top.clamp(1, 200)).map_err(err)).await
}

// ── Soundscape ────────────────────────────────────────────────────────

fn run_soundscape(j: SoundscapeJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    let seg = j.segment_s.clamp(10.0, 3600.0);
    let todo = store::soundscape_missing(&*cat.lock().map_err(err)?, seg, SOUNDSCAPE_V, ids).map_err(err)?;
    p.skip(ids.len() - todo.len());
    each(cat, &todo, p, |_, path, cancel| {
        let mut out = Vec::new();
        let mut rate = 0;
        // passages end on piece borders
        passages(path, (PASSAGE_S / seg).ceil().max(1.0) * seg, 0.0, cancel, |t, _, x, sr| {
            rate = sr;
            out.extend(indices::segments(x, sr, seg).into_iter().map(|mut s| { s.t0 += t; s }));
            Ok(())
        })?;
        if cancel.load(Ordering::SeqCst) { return Err("cancelled".into()); }
        Ok((rate, segments_json(&out)))
    }, |c, id, (rate, json)| { store::put_soundscape(c, id, seg, SOUNDSCAPE_V, rate, &json).map_err(err)?; Ok(1) })
}

/// Two decimals for indices and levels, whole decibels ×10 are enough for spectra.
fn segments_json(s: &[indices::Segment]) -> String {
    let mut v = serde_json::to_value(s).unwrap_or_default();
    for o in v.as_array_mut().into_iter().flatten().filter_map(|x| x.as_object_mut()) {
        for (k, x) in o.iter_mut() {
            let round = |x: &serde_json::Value, d: f64| x.as_f64().map(|f| serde_json::json!((f * d).round() / d));
            match x {
                serde_json::Value::Array(a) => for e in a.iter_mut() { if let Some(r) = round(e, 10.0) { *e = r; } },
                _ => { let d = if matches!(k.as_str(), "aci" | "t0" | "seconds" | "leq" | "l10" | "l50" | "l90" | "peak") { 100.0 } else { 1e4 };
                    if let Some(r) = round(x, d) { *x = r; } }
            }
        }
    }
    v.to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Soundscape { rows: Vec<store::SoundscapeRow>, total: i64 }

#[tauri::command]
pub async fn soundscape_rows(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter, segment_s: f64) -> Result<Soundscape, String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let (rows, total) = store::soundscape(&*cat.lock().map_err(err)?, &filter, segment_s, SOUNDSCAPE_V).map_err(err)?;
        Ok(Soundscape { rows, total })
    }).await
}

// ── Detectors ─────────────────────────────────────────────────────────

/// Signals of a whole recording; passages overlap so that a signal on a border is found once and whole.
fn detect_file(path: &Path, params: &detect::Params, cancel: &AtomicBool) -> Result<Vec<detect::Signal>, String> {
    let margin = params.max_duration.clamp(1.0, 60.0) + params.noise_block.min(60.0);
    let mut out = Vec::new();
    passages(path, PASSAGE_S, margin, cancel, |a, b, x, sr| {
        let from = if a > 0.0 { (a - margin).max(0.0) } else { 0.0 };
        out.extend(detect::detect(x, sr, params).into_iter().map(|mut s| { s.t0 += from; s.t1 += from; s }).filter(|s| s.t0 >= a && s.t0 < b));
        Ok(())
    })?;
    Ok(out)
}

fn match_file(path: &Path, t: &template::Template, min_score: f64, cancel: &AtomicBool) -> Result<Vec<template::Match>, String> {
    let margin = t.seconds + 1.0;
    let mut out = Vec::new();
    passages(path, PASSAGE_S, margin, cancel, |a, b, x, sr| {
        let from = if a > 0.0 { (a - margin).max(0.0) } else { 0.0 };
        out.extend(template::find(x, sr, t, min_score).into_iter().map(|mut m| { m.t0 += from; m.t1 += from; m }).filter(|m| m.t0 >= a && m.t0 < b));
        Ok(())
    })?;
    Ok(out)
}

/// The run of a detector with these settings, and which of the recordings it has not seen.
fn detector_run(cat: &Arc<Mutex<Catalog>>, ids: &[i64], model: String, params: serde_json::Value) -> Result<(i64, Vec<i64>), String> {
    let c = cat.lock().map_err(err)?;
    let run = runs::ensure_run(&c, &runs::RunSpec { kind: "detector".into(), model, model_version: Some("1".into()), params_json: params.to_string() }).map_err(err)?;
    let todo = runs::uncovered(&c, run, ids).map_err(err)?;
    Ok((run, todo))
}

fn run_detect(j: DetectJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    let name = j.name.trim().to_string();
    let model = if j.params.level_db.is_some() { "Amplitude detector" } else { "Energy detector" };
    let (run, todo) = detector_run(cat, ids, format!("{model}: {name}"), serde_json::json!({ "name": name, "params": j.params }))?;
    p.skip(ids.len() - todo.len());
    each(cat, &todo, p, |_, path, cancel| {
        let s = detect_file(path, &j.params, cancel)?;
        if cancel.load(Ordering::SeqCst) { return Err("cancelled".into()); }
        Ok(s)
    }, |c, id, s| {
        let dets: Vec<runs::Det> = s.iter().map(|s| runs::Det { t0: s.t0, t1: s.t1, f0: Some(s.f0), f1: Some(s.f1), class: name.clone(), score: s.score }).collect();
        runs::store_results(c, run, id, &dets).map_err(err)?;
        Ok(dets.len())
    })
}

fn run_template(j: TemplateJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    let t = &j.template;
    if t.bands == 0 || t.data.is_empty() || t.data.len() % t.bands != 0 { return Err("damaged template".into()); }
    let name = j.name.trim().to_string();
    // the template itself is part of the settings, as a short key
    let sum = t.data.iter().fold(0xcbf29ce484222325u64, |h, v| (h ^ v.to_bits() as u64).wrapping_mul(0x100000001b3));
    let (run, todo) = detector_run(cat, ids, format!("Template: {name}"), serde_json::json!({ "name": name, "minScore": j.min_score,
        "template": format!("{sum:016x}"), "f0": t.f0, "f1": t.f1, "seconds": t.seconds }))?;
    p.skip(ids.len() - todo.len());
    each(cat, &todo, p, |_, path, cancel| {
        let m = match_file(path, t, j.min_score, cancel)?;
        if cancel.load(Ordering::SeqCst) { return Err("cancelled".into()); }
        Ok(m)
    }, |c, id, m| {
        let dets: Vec<runs::Det> = m.iter().map(|m| runs::Det { t0: m.t0, t1: m.t1, f0: Some(t.f0), f1: Some(t.f1), class: name.clone(), score: m.score }).collect();
        runs::store_results(c, run, id, &dets).map_err(err)?;
        Ok(dets.len())
    })
}

/// A recording of the catalog (id) or a file of the project (absolute path).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRef { pub recording_id: Option<i64>, pub path: Option<String> }

fn locate(cat: &Arc<Mutex<Catalog>>, r: &FileRef) -> Result<PathBuf, String> {
    let c = cat.lock().map_err(err)?;
    let machine = machine_name();
    let id = match (r.recording_id, &r.path) {
        (Some(id), _) => Some(id),
        // only files the project knows: the page must not read others
        (None, Some(p)) => aw_catalog::recordings_by_paths(&c, std::slice::from_ref(p), &machine).map_err(err)?.first().copied(),
        _ => None,
    };
    id.and_then(|id| aw_catalog::recording_path(&c, id, &machine).ok().flatten()).ok_or_else(|| "the recording is not in the project's catalog".into())
}

/// What the detector finds in one recording: to try settings before they run on the view.
#[tauri::command]
pub async fn detect_preview(state: tauri::State<'_, CatalogState>, project_root: String, file: FileRef, params: detect::Params) -> Result<Vec<detect::Signal>, String> {
    let cat = state.get(&project_root)?;
    blocking(move || detect_file(&locate(&cat, &file)?, &params, &AtomicBool::new(false))).await
}

/// Template from a box in a recording, with what it finds in the same recording.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplatePreview { template: template::Template, matches: Vec<template::Match> }

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn template_preview(state: tauri::State<'_, CatalogState>, project_root: String, file: FileRef, t0: f64, t1: f64,
    f0: Option<f64>, f1: Option<f64>, min_score: f64) -> Result<TemplatePreview, String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let path = locate(&cat, &file)?;
        // surroundings tell what background is
        let from = (t0 - 10.0).max(0.0);
        let (x, sr) = audio::read_mono(&path, from, t1 + 10.0).map_err(err)?;
        let template = template::make(&x, sr, t0 - from, t1 - from, f0.unwrap_or(0.0), f1.unwrap_or(0.0))
            .ok_or("this box cannot be a template: it is too small, or nothing in it stands out from its surroundings")?;
        let matches = match_file(&path, &template, min_score, &AtomicBool::new(false))?;
        Ok(TemplatePreview { template, matches })
    }).await
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn project(dir: &Path) -> (Arc<Mutex<Catalog>>, Vec<i64>) {
        std::fs::create_dir_all(dir).unwrap();
        let cat = Catalog::open_in_memory().unwrap();
        let root = cat.add_root("r", "referenced", &machine_name(), &dir.to_string_lossy()).unwrap();
        let mut ids = Vec::new();
        for (i, name) in ["A_20240501_040000.wav", "A_20240501_050000.wav", "broken.wav"].iter().enumerate() {
            let p = dir.join(name);
            if i == 2 { std::fs::write(&p, b"nonsense").unwrap(); } else {
                let mut seed = 1 + i as u32;
                let x: Vec<f32> = (0..24_000 * 20).map(|k| {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    let t = k as f64 / 24_000.0;
                    let call = if (5.0..5.5).contains(&t) || (12.0..12.5).contains(&t) { 0.2 * (2.0 * std::f64::consts::PI * 4000.0 * t).sin() } else { 0.0 };
                    (call + 0.01 * (seed as f64 / 4_294_967_296.0 - 0.5)) as f32
                }).collect();
                audio::write_wav(&p, &[x], 24_000, audio::SampleFormat::Pcm16, None).unwrap();
            }
            cat.conn.execute("INSERT INTO asset(uid, root_id, rel_path, size, mtime) VALUES (?1, ?2, ?1, 1, 0)", rusqlite_params(name, root)).unwrap();
            let asset = cat.conn.last_insert_rowid();
            cat.conn.execute(&format!("INSERT INTO recording(uid, asset_id, source, start_ms, duration_s) VALUES ('{name}', {asset}, 'file', {}, 20)", 1_714_536_000_000i64 + i as i64 * 3_600_000), ()).unwrap();
            ids.push(cat.conn.last_insert_rowid());
        }
        (Arc::new(Mutex::new(cat)), ids)
    }
    fn rusqlite_params(name: &str, root: i64) -> (String, i64) { (name.to_string(), root) }

    pub(crate) struct Tmp(pub PathBuf);
    impl Tmp { pub(crate) fn new(n: &str) -> Self { let p = std::env::temp_dir().join(format!("sv-{n}-{}", std::process::id())); let _ = std::fs::remove_dir_all(&p); Self(p) } }
    impl Drop for Tmp { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

    #[test]
    fn detector_measurement_and_soundscape_over_a_project() {
        let dir = Tmp::new("analysis");
        let (cat, ids) = project(&dir.0);
        let job = runs::create_job(&cat.lock().unwrap(), "detect", "{}", "{}").unwrap();
        let mut p = Progress::silent(job, ids.len());
        let params = serde_json::json!({ "name": "Tone", "params": { "freqMin": 3000, "freqMax": 5000 } }).to_string();
        assert!(run("detect", &params, &cat, &ids, &mut p).unwrap());
        assert_eq!((p.event().detections, p.event().errors, p.event().done), (4, 1, 3), "two calls in each readable file");
        let run_id = runs::list_runs(&cat.lock().unwrap()).unwrap()[0].id;
        // again: only the broken file is tried once more
        let mut p = Progress::silent(job, ids.len());
        run("detect", &params, &cat, &ids, &mut p).unwrap();
        assert_eq!(p.event().skipped, 2);

        let source = Source::Run { run_id, min_score: 0.0 };
        let mut p = Progress::silent(job, ids.len());
        run("measure", &serde_json::to_string(&MeasureJob { source: source.clone(), floor_hz: 250.0 }).unwrap(), &cat, &ids, &mut p).unwrap();
        let (calls, _) = store::calls(&cat.lock().unwrap(), &Filter::default(), &source, MEASURE_V, 250.0, 10).unwrap();
        assert_eq!(calls.len(), 4);
        for c in &calls {
            let v = c.values.as_ref().unwrap();
            assert!((v["peakFreq"].as_f64().unwrap() - 4000.0).abs() < 50.0 && v["snrDb"].as_f64().unwrap() > 20.0, "{v}");
        }

        let mut p = Progress::silent(job, ids.len());
        run("soundscape", r#"{"segmentS":10}"#, &cat, &ids, &mut p).unwrap();
        let (rows, _) = store::soundscape(&cat.lock().unwrap(), &Filter::default(), 10.0, SOUNDSCAPE_V).unwrap();
        assert_eq!(rows.iter().map(|r| r.segments.as_array().unwrap().len()).collect::<Vec<_>>(), [2, 2]);
    }

    #[test]
    fn cancelling_stops_between_recordings() {
        let dir = Tmp::new("cancel");
        let (cat, ids) = project(&dir.0);
        let job = runs::create_job(&cat.lock().unwrap(), "soundscape", "{}", "{}").unwrap();
        let mut p = Progress::silent(job, ids.len());
        p.cancel.store(true, Ordering::SeqCst);
        assert!(!run("soundscape", r#"{"segmentS":10}"#, &cat, &ids, &mut p).unwrap());
        assert_eq!(p.event().done, 0);
    }

    #[test]
    fn long_recordings_in_passages_find_the_same() {
        let dir = Tmp::new("passages");
        let (_, _) = project(&dir.0);
        let path = dir.0.join("A_20240501_040000.wav");
        let p = detect::Params { freq_min: 3000.0, freq_max: 5000.0, ..Default::default() };
        let never = AtomicBool::new(false);
        let whole = detect_file(&path, &p, &never).unwrap();
        let mut parts = Vec::new();
        // border at 5.2 s: inside the first call
        passages(&path, 5.2, 3.0, &never, |a, b, x, sr| {
            let from = if a > 0.0 { (a - 3.0).max(0.0) } else { 0.0 };
            parts.extend(detect::detect(x, sr, &p).into_iter().map(|mut s| { s.t0 += from; s }).filter(|s| s.t0 >= a && s.t0 < b));
            Ok(())
        }).unwrap();
        assert_eq!(whole.len(), 2);
        assert_eq!(parts.len(), 2, "{parts:?}");
        assert!(whole.iter().zip(&parts).all(|(a, b)| (a.t0 - b.t0).abs() < 0.02));
    }
}
