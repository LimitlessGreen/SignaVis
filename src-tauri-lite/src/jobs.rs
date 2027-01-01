// ═══════════════════════════════════════════════════════════════════════
// jobs.rs — task queue of a catalog project (Lite 2.0, phase 4 step 2)
//
// Kinds: "birdnet" (here); measurements, soundscape, detectors and export
// are in analysis.rs and export.rs.
// "Run BirdNET on view": a job holds the recording ids of the view at the
// time it was queued; the runner computes BirdNET natively (aw-birdnet) for
// those the run has not covered yet and writes run / detection / coverage per
// recording in one transaction. One runner at a time; cancel takes effect
// between recordings; jobs left `running` by a quit continue at the next
// start (jobs_resume). Progress as JOBS_EVENT.
//
// Model: <app data>/models/birdnet-v3.0 (downloaded from the SignaVis pages),
// or SIGNAVIS_BIRDNET_MODEL_DIR (development).
// ═══════════════════════════════════════════════════════════════════════

use aw_catalog::{Catalog, query::Filter, runs::{self, BirdnetParams}};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

use crate::catalog::CatalogState;

pub const JOBS_EVENT: &str = "lite-jobs";
pub const MODEL_EVENT: &str = "lite-birdnet-model";
const MODEL_ENV: &str = "SIGNAVIS_BIRDNET_MODEL_DIR";
const MODEL_BASE: &str = "https://limitlessgreen.github.io/SignaVis/models/birdnet-v3.0/";
const MODEL_FILES: [&str; 6] = [
    "model_config.json",
    "BirdNET+_V3.0_Global_10K_FP16_BNL.onnx",
    "BirdNET+_V3.0_Global_10K_FP16_BNL_Labels.csv",
    "BirdNET+_V3.0_Global_10K_FP16_BNL_ScoreBlacklist.json",
    "BirdNET+_Geomodel_V3.0.4_Global_10K_FP16_BNL.onnx",
    "BirdNET+_Geomodel_V3.0.4_Global_10K_FP16_BNL_Labels.txt",
];

#[derive(Default)]
pub struct JobsState {
    runner: Arc<Mutex<Runner>>,
    cancel: Arc<AtomicBool>,
}

/// Lock order: `Runner` before a catalog (claiming, cancelling and stopping must not overlap).
#[derive(Default)]
struct Runner {
    running: bool,
    /// Job worked on now: job ids are counted per project.
    current: Option<(String, i64)>,
    /// Projects that may have queued jobs, the one worked on first.
    projects: VecDeque<(String, Arc<Mutex<Catalog>>)>,
}

fn err(e: impl std::fmt::Display) -> String { e.to_string() }

// ── Model ─────────────────────────────────────────────────────────────

fn model_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os(MODEL_ENV).filter(|v| !v.is_empty()) { return Ok(p.into()); }
    Ok(app.path().app_data_dir().map_err(err)?.join("models").join("birdnet-v3.0"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BirdnetModelStatus { present: bool, path: String }

#[tauri::command]
pub fn birdnet_model_status(app: tauri::AppHandle) -> Result<BirdnetModelStatus, String> {
    let dir = model_dir(&app)?;
    Ok(BirdnetModelStatus { present: MODEL_FILES.iter().all(|f| dir.join(f).is_file()), path: dir.to_string_lossy().into() })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelProgress { file: String, bytes: u64, total: u64 }

/// Fetch the model files that are missing. A file is kept only when complete (Content-Length).
#[tauri::command]
pub async fn birdnet_model_download(app: tauri::AppHandle) -> Result<BirdnetModelStatus, String> {
    let dir = model_dir(&app)?;
    tokio::fs::create_dir_all(&dir).await.map_err(err)?;
    for f in MODEL_FILES {
        let target = dir.join(f);
        if target.is_file() { continue; }
        let url = format!("{MODEL_BASE}{}", f.replace('+', "%2B"));
        let mut res = reqwest::get(&url).await.map_err(|e| format!("{url}: {e}"))?;
        if !res.status().is_success() { return Err(format!("{url}: HTTP {}", res.status())); }
        let total = res.content_length().unwrap_or(0);
        let tmp = target.with_extension("part");
        let mut bytes = 0u64;
        let mut last = 0u64;
        {
            use std::io::Write;
            let mut out = std::fs::File::create(&tmp).map_err(err)?;
            while let Some(chunk) = res.chunk().await.map_err(err)? {
                out.write_all(&chunk).map_err(err)?;
                bytes += chunk.len() as u64;
                if bytes - last > (1 << 20) {
                    last = bytes;
                    let _ = app.emit(MODEL_EVENT, ModelProgress { file: f.into(), bytes, total });
                }
            }
        }
        // a cut connection must not leave a short model (seen: 47 of 67 MB without an error)
        if total > 0 && bytes != total {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("{f}: {bytes} of {total} bytes"));
        }
        std::fs::rename(&tmp, &target).map_err(err)?;
    }
    birdnet_model_status(app)
}

// ── Jobs ──────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target { label: String, ids: Vec<i64> }

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JobEvent {
    project_root: String,
    job_id: i64,
    kind: String,
    /// running / done / failed / cancelled / queued
    status: String,
    pub(crate) done: usize,
    total: usize,
    pub(crate) skipped: usize,
    /// What the task made: detections, measured calls, files.
    pub(crate) detections: usize,
    pub(crate) errors: usize,
    current: Option<String>,
    error: Option<String>,
}

/// Progress of the running task: events for the page, state in the catalog, cancel.
pub struct Progress { app: Option<tauri::AppHandle>, ev: JobEvent, last: Instant, pub(crate) cancel: Arc<AtomicBool>, /** When the task was queued (ms): the same after a restart. */ pub(crate) created: i64 }

impl Progress {
    fn new(app: &tauri::AppHandle, project_root: &str, job: &runs::JobInfo, total: usize, cancel: &Arc<AtomicBool>) -> Self {
        let p = Self { app: Some(app.clone()), last: Instant::now(), cancel: cancel.clone(), created: job.created_at, ev: JobEvent { project_root: project_root.into(), job_id: job.id,
            kind: job.kind.clone(), status: "running".into(), total, ..Default::default() } };
        p.emit();
        p
    }
    #[cfg(test)]
    pub(crate) fn silent(job: i64, total: usize) -> Self {
        Self { app: None, last: Instant::now(), cancel: Default::default(), created: 1, ev: JobEvent { job_id: job, total, ..Default::default() } }
    }
    #[cfg(test)]
    pub(crate) fn event(&self) -> &JobEvent { &self.ev }
    fn emit(&self) { if let Some(a) = &self.app { let _ = a.emit(JOBS_EVENT, self.ev.clone()); } }
    /// Recordings that need nothing (already done with the same settings).
    pub(crate) fn skip(&mut self, n: usize) { self.ev.skipped += n; self.ev.done += n; self.emit(); }
    /// Recordings that come on top of the view's.
    pub(crate) fn more(&mut self, n: usize) { self.ev.total += n; self.emit(); }
    /// What goes on after the recordings.
    pub(crate) fn note(&mut self, text: &str) { self.ev.current = Some(text.into()); self.emit(); }
    pub(crate) fn found(&mut self, n: usize) { self.ev.detections += n; }
    pub(crate) fn error(&mut self, c: &Catalog, recording: i64, e: &str) -> Result<(), String> {
        self.ev.errors += 1;
        runs::job_error(c, self.ev.job_id, Some(recording), e).map_err(err)
    }
    /// One more recording is done; page and catalog hear of it twice a second.
    pub(crate) fn step(&mut self, c: &Catalog, name: Option<String>) -> Result<(), String> {
        self.ev.done += 1;
        self.ev.current = name;
        if self.last.elapsed() > Duration::from_millis(500) {
            self.last = Instant::now();
            runs::set_job(c, self.ev.job_id, "running", self.ev.done as f64 / self.ev.total.max(1) as f64).map_err(err)?;
            self.emit();
        }
        Ok(())
    }
    fn end(mut self, c: &Catalog, finished: bool) -> Result<(), String> {
        let part = if finished { 1.0 } else { self.ev.done as f64 / self.ev.total.max(1) as f64 };
        self.ev.status = if finished { "done" } else { "cancelled" }.into();
        self.ev.current = None;
        runs::set_job(c, self.ev.job_id, &self.ev.status, part).map_err(err)?;
        self.emit();
        Ok(())
    }
}

/// Queue "BirdNET on view": the ids matching `filter` now; `label` names the view in the list.
#[tauri::command]
pub async fn jobs_birdnet_start(
    app: tauri::AppHandle, cat_state: tauri::State<'_, CatalogState>, jobs: tauri::State<'_, JobsState>,
    project_root: String, filter: Filter, label: String, params: BirdnetParams,
) -> Result<i64, String> {
    let params = serde_json::to_string(&params).map_err(err)?;
    queue(app, &cat_state, &jobs, project_root, &filter, label, "birdnet", &params)
}

/// Put a task on the recordings that match `filter` now into the queue.
#[allow(clippy::too_many_arguments)]
pub(crate) fn queue(app: tauri::AppHandle, cat_state: &CatalogState, jobs: &JobsState, project_root: String, filter: &Filter,
    label: String, kind: &str, params: &str) -> Result<i64, String> {
    let cat = cat_state.get(&project_root)?;
    let id = {
        let c = cat.lock().map_err(err)?;
        let ids = aw_catalog::query::ids(&c, filter).map_err(err)?;
        if ids.is_empty() { return Err("the view has no recordings".into()); }
        let target = serde_json::to_string(&Target { label, ids }).map_err(err)?;
        runs::create_job(&c, kind, &target, params).map_err(err)?
    };
    kick(app, cat, jobs, project_root);
    Ok(id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRow {
    #[serde(flatten)]
    info: runs::JobInfo,
    label: String,
    total: usize,
}

#[tauri::command]
pub async fn jobs_list(cat_state: tauri::State<'_, CatalogState>, project_root: String) -> Result<Vec<JobRow>, String> {
    let cat = cat_state.get(&project_root)?;
    let c = cat.lock().map_err(err)?;
    Ok(runs::list_jobs(&c).map_err(err)?.into_iter().map(|info| {
        let t: Option<Target> = serde_json::from_str(&info.target_json).ok();
        JobRow { label: t.as_ref().map(|t| t.label.clone()).unwrap_or_default(), total: t.map_or(0, |t| t.ids.len()),
            info: runs::JobInfo { target_json: String::new(), ..info } }   // the id list stays in the catalog
    }).collect())
}

#[tauri::command]
pub async fn jobs_errors(cat_state: tauri::State<'_, CatalogState>, project_root: String, id: i64) -> Result<Vec<(Option<String>, String)>, String> {
    let cat = cat_state.get(&project_root)?;
    let c = cat.lock().map_err(err)?;
    runs::job_errors(&c, id).map_err(err)
}

#[tauri::command]
pub async fn runs_list(cat_state: tauri::State<'_, CatalogState>, project_root: String) -> Result<Vec<runs::RunInfo>, String> {
    let cat = cat_state.get(&project_root)?;
    let c = cat.lock().map_err(err)?;
    runs::list_runs(&c).map_err(err)
}

/// Cancel: a queued job at once, the running one after its current recording.
#[tauri::command]
pub async fn jobs_cancel(app: tauri::AppHandle, cat_state: tauri::State<'_, CatalogState>, jobs: tauri::State<'_, JobsState>,
    project_root: String, id: i64) -> Result<(), String> {
    let cat = cat_state.get(&project_root)?;
    let runner = jobs.runner.lock().map_err(err)?;
    if runner.current.as_ref().is_some_and(|(root, job)| *root == project_root && *job == id) {
        jobs.cancel.store(true, Ordering::SeqCst);
        return Ok(());
    }
    let c = cat.lock().map_err(err)?;
    if runs::job(&c, id).map_err(err)?.is_some_and(|j| j.status == "queued") {
        runs::set_job(&c, id, "cancelled", 0.0).map_err(err)?;
        let kind = runs::job(&c, id).map_err(err)?.map(|j| j.kind).unwrap_or_default();
        let _ = app.emit(JOBS_EVENT, JobEvent { project_root, job_id: id, kind, status: "cancelled".into(), ..Default::default() });
    }
    Ok(())
}

/// Opening a project: jobs a quit interrupted go back to the queue and the runner starts.
#[tauri::command]
pub async fn jobs_resume(app: tauri::AppHandle, cat_state: tauri::State<'_, CatalogState>, jobs: tauri::State<'_, JobsState>,
    project_root: String) -> Result<usize, String> {
    let cat = cat_state.get(&project_root)?;
    let (n, queued) = {
        let runner = jobs.runner.lock().map_err(err)?;
        let c = cat.lock().map_err(err)?;
        let n = if runner.current.as_ref().is_some_and(|(root, _)| *root == project_root) { 0 } else { runs::requeue_interrupted(&c).map_err(err)? };
        (n, runs::next_queued(&c).map_err(err)?.is_some())
    };
    if queued { kick(app, cat, &jobs, project_root); }
    Ok(n)
}

/// Start the runner unless it runs; it takes queued jobs, project by project, until none is left.
fn kick(app: tauri::AppHandle, cat: Arc<Mutex<Catalog>>, jobs: &JobsState, project_root: String) {
    let (runner, cancel) = (jobs.runner.clone(), jobs.cancel.clone());
    {
        let Ok(mut r) = runner.lock() else { return };
        if !r.projects.iter().any(|(root, _)| *root == project_root) { r.projects.push_back((project_root, cat)); }
        if r.running { return; }
        r.running = true;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut model: Option<aw_birdnet::BirdNet> = None;
        while let Some((project_root, cat, job)) = claim(&runner, &cancel) {
            let r = match job.kind.as_str() {
                "birdnet" => run_birdnet_job(&app, &cat, &project_root, &job, &mut model, &cancel),
                kind => run_analysis_job(&app, &cat, &project_root, &job, kind, &cancel),
            };
            if let Err(e) = r {
                eprintln!("[jobs] job {} failed: {e}", job.id);
                if let Ok(c) = cat.lock() { let _ = runs::set_job(&c, job.id, "failed", job.progress); }
                let _ = app.emit(JOBS_EVENT, JobEvent { project_root: project_root.clone(), job_id: job.id, kind: job.kind.clone(),
                    status: "failed".into(), error: Some(e), ..Default::default() });
            }
            if let Ok(mut r) = runner.lock() { r.current = None; }
        }
    });
}

/// Next job, marked running; None (and the runner marked stopped) when no project has one left.
fn claim(runner: &Mutex<Runner>, cancel: &AtomicBool) -> Option<(String, Arc<Mutex<Catalog>>, runs::JobInfo)> {
    let mut r = runner.lock().ok()?;
    while let Some((root, cat)) = r.projects.front().cloned() {
        let job = cat.lock().ok().and_then(|c| {
            let job = runs::next_queued(&c).ok().flatten()?;
            runs::set_job(&c, job.id, "running", job.progress).ok()?;
            Some(job)
        });
        if let Some(job) = job {
            cancel.store(false, Ordering::SeqCst);
            r.current = Some((root.clone(), job.id));
            return Some((root, cat, job));
        }
        r.projects.pop_front();
    }
    r.running = false;
    None
}

fn run_analysis_job(app: &tauri::AppHandle, cat: &Arc<Mutex<Catalog>>, project_root: &str, job: &runs::JobInfo, kind: &str, cancel: &Arc<AtomicBool>) -> Result<(), String> {
    let target: Target = serde_json::from_str(&job.target_json).map_err(err)?;
    let mut p = Progress::new(app, project_root, job, target.ids.len(), cancel);
    let finished = crate::analysis::run(kind, job.params_json.as_deref().unwrap_or("{}"), cat, &target.ids, &mut p)?;
    p.end(&*cat.lock().map_err(err)?, finished)
}

/// What was found in audio that has been replaced meanwhile (`mark`: see `audio_mark`) does not count for the new one.
fn keep_if_current(c: &mut Catalog, run: i64, id: i64, dets: Vec<runs::Det>, place: Option<&str>, mark: (Option<i64>, Option<i64>)) -> Result<usize, String> {
    if crate::analysis::audio_mark(c, id)? != mark { return Err(crate::analysis::REPLACED.into()); }
    runs::store_results_at(c, run, id, &dets, place).map_err(err)?;
    Ok(dets.len())
}

fn run_birdnet_job(app: &tauri::AppHandle, cat: &Arc<Mutex<Catalog>>, project_root: &str, job: &runs::JobInfo,
    model: &mut Option<aw_birdnet::BirdNet>, cancel: &AtomicBool) -> Result<(), String> {
    let params: BirdnetParams = serde_json::from_str(job.params_json.as_deref().unwrap_or("{}")).map_err(err)?;
    let target: Target = serde_json::from_str(&job.target_json).map_err(err)?;
    let mut ev = JobEvent { project_root: project_root.into(), job_id: job.id, kind: job.kind.clone(), status: "running".into(), total: target.ids.len(), ..Default::default() };
    if model.is_none() {
        ev.current = Some("loading BirdNET…".into());
        let _ = app.emit(JOBS_EVENT, ev.clone());
        let dir = model_dir(app)?;
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).saturating_sub(2).clamp(1, 8);
        *model = Some(aw_birdnet::BirdNet::load(&dir, threads).map_err(|e| format!("BirdNET model ({}): {e}", dir.display()))?);
    }
    let bn = model.as_mut().unwrap();
    let spec = params.spec(&bn.model_id, bn.has_geo());
    let (run_id, todo) = {
        let c = cat.lock().map_err(err)?;
        let run_id = runs::ensure_run(&c, &spec).map_err(err)?;
        (run_id, runs::uncovered(&c, run_id, &target.ids).map_err(err)?)
    };
    ev.skipped = target.ids.len() - todo.len();
    ev.done = ev.skipped;
    let opts = aw_birdnet::Options { overlap: params.overlap, min_confidence: params.min_confidence,
        geo_threshold: if params.use_geo { params.geo_threshold } else { 0.0 }, batch: 8 };
    // Recordings of one place and week share a geo call.
    let mut geo_cache: HashMap<String, Vec<f32>> = HashMap::new();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    for id in todo {
        if cancel.load(Ordering::SeqCst) {
            let c = cat.lock().map_err(err)?;
            runs::set_job(&c, job.id, "cancelled", ev.done as f64 / ev.total as f64).map_err(err)?;
            ev.status = "cancelled".into();
            let _ = app.emit(JOBS_EVENT, ev);
            return Ok(());
        }
        // before the file is fetched or read
        let (tgt, mark) = { let c = cat.lock().map_err(err)?; (runs::target(&c, id).map_err(err)?, crate::analysis::audio_mark(&c, id)?) };
        let place = tgt.as_ref().filter(|_| params.use_geo && bn.has_geo()).map(|t| t.place());
        let result = (|| -> Result<Vec<runs::Det>, String> {
            let path = crate::server_source::local_file(cat, id)?;
            ev.current = path.file_name().map(|n| n.to_string_lossy().into_owned());
            let (pcm, sr) = crate::embeddings::decode_mono(&path)?;
            let geo = match (&place, tgt.as_ref().and_then(|t| Some((t, t.lat?, t.lon?)))) {
                (Some(key), Some((t, lat, lon))) => {
                    if !geo_cache.contains_key(key) {
                        let week = t.start_ms.map(|s| aw_birdnet::geo_week_at(s, t.local_offset_min.unwrap_or(0)));
                        geo_cache.insert(key.clone(), bn.geo_scores(lat as f32, lon as f32, week).map_err(err)?);
                    }
                    geo_cache.get(key)
                }
                _ => None,
            };
            let det = bn.analyze(&pcm, sr, geo.map(|g| g.as_slice()), &opts).map_err(err)?;
            Ok(det.into_iter().map(|d| runs::Det {
                t0: d.start, t1: d.end, f0: None, f1: None, class: bn.labels()[d.class].scientific.clone(), score: d.confidence as f64,
            }).collect())
        })();
        {
            let mut c = cat.lock().map_err(err)?;
            match result.and_then(|dets| keep_if_current(&mut c, run_id, id, dets, place.as_deref(), mark)) {
                Ok(n) => ev.detections += n,
                Err(e) => { ev.errors += 1; runs::job_error(&c, job.id, Some(id), &e).map_err(err)?; }
            }
            ev.done += 1;
            if last_emit.elapsed() > Duration::from_millis(500) {
                runs::set_job(&c, job.id, "running", ev.done as f64 / ev.total as f64).map_err(err)?;
            }
        }
        if last_emit.elapsed() > Duration::from_millis(500) {
            last_emit = Instant::now();
            let _ = app.emit(JOBS_EVENT, ev.clone());
        }
    }
    let c = cat.lock().map_err(err)?;
    runs::set_job(&c, job.id, "done", 1.0).map_err(err)?;
    ev.status = "done".into();
    ev.current = None;
    let _ = app.emit(JOBS_EVENT, ev);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_in_replaced_audio_are_not_kept() {
        let dir = crate::analysis::tests::Tmp::new("replaced");
        let (cat, ids) = crate::analysis::tests::project(&dir.0);
        let c = &mut *cat.lock().unwrap();
        let run = runs::ensure_run(c, &runs::RunSpec { kind: "inference".into(), model: "BirdNET".into(), model_version: None, params_json: "{}".into() }).unwrap();
        let dets = || vec![runs::Det { t0: 0.0, t1: 3.0, f0: None, f1: None, class: "Strix aluco".into(), score: 0.9 }];
        let mark = crate::analysis::audio_mark(c, ids[0]).unwrap();
        assert_eq!(keep_if_current(c, run, ids[0], dets(), None, mark), Ok(1));
        let mark = crate::analysis::audio_mark(c, ids[1]).unwrap();
        c.conn.execute("UPDATE asset SET size = size + 1", ()).unwrap();
        assert!(keep_if_current(c, run, ids[1], dets(), None, mark).unwrap_err().contains("replaced"));
        assert_eq!(runs::uncovered(c, run, &ids[..2]).unwrap(), [ids[1]], "the next run computes it");
    }

    /// The catalog notes places without knowing the model: its weeks must be the model's.
    #[test]
    fn the_catalog_counts_weeks_as_birdnet_does() {
        for day in 0..1500i64 {
            for offset in [-600, 0, 120] {
                let t = runs::RecTarget { id: 1, start_ms: Some(day * 86_400_000 + 80_000_000), local_offset_min: Some(offset), lat: Some(-1.0004), lon: Some(8.5) };
                assert_eq!(t.place(), format!("-1000 8500 {}", aw_birdnet::geo_week_at(t.start_ms.unwrap(), offset)));
            }
        }
    }

    #[test]
    fn jobs_of_every_project_are_claimed_and_cancelled_ones_are_not() {
        let cat = || Arc::new(Mutex::new(Catalog::open_in_memory().unwrap()));
        let (a, b) = (cat(), cat());
        let runner = Mutex::new(Runner { running: true, ..Default::default() });
        for (root, c) in [("a", &a), ("b", &b)] {
            let g = c.lock().unwrap();
            runs::create_job(&g, "birdnet", "{}", "{}").unwrap();
            let gone = runs::create_job(&g, "birdnet", "{}", "{}").unwrap();
            runs::set_job(&g, gone, "cancelled", 0.0).unwrap();
            runner.lock().unwrap().projects.push_back((root.into(), c.clone()));
        }
        let cancel = AtomicBool::new(true);
        assert_eq!(claim(&runner, &cancel).unwrap().0, "a");
        assert!(!cancel.load(Ordering::SeqCst));
        assert_eq!(claim(&runner, &cancel).unwrap().0, "b");
        assert!(claim(&runner, &cancel).is_none());
        assert!(!runner.lock().unwrap().running, "the next kick starts a new runner");
    }
}
