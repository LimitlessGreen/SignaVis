//! Computes jobs for a SignaVis coordinator: claims a task, analyses its recordings one after the other
//! and delivers each. Uses the same BirdNET code and run settings as SignaVis Lite.

mod client;
mod model;

use aw_birdnet::BirdNet;
use aw_catalog::{decode::MonoStream, runs::BirdnetParams};
use clap::Parser;
use client::{Api, Failure};
use signavis_protocol::{Capability, ClaimRequest, Delivery, Detection, Outcome, Recording, Release, Task};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, atomic::{AtomicBool, Ordering}};
use std::time::{Duration, Instant};

type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Parser)]
#[command(version, about = "SignaVis worker: computes jobs for a coordinator")]
struct Args {
    /// Address of the coordinator, e.g. http://nas:8790
    #[arg(long, env = "SIGNAVIS_SERVER")]
    server: String,
    /// Token with the role worker.
    #[arg(long, env = "SIGNAVIS_TOKEN", hide_env_values = true)]
    token: String,
    /// Name of this worker; every running one needs its own.
    #[arg(long, env = "SIGNAVIS_WORKER_NAME")]
    name: Option<String>,
    /// The coordinator's data folder as seen from here. Without it, or for files not found there, audio comes over HTTP.
    #[arg(long, env = "SIGNAVIS_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// BirdNET model folder; missing files are downloaded.
    #[arg(long, env = "SIGNAVIS_BIRDNET_MODEL_DIR", default_value = "models/birdnet-v3.0")]
    model_dir: PathBuf,
    /// Threads per inference [default: cores − 2, at most 8]
    #[arg(long, env = "SIGNAVIS_THREADS")]
    threads: Option<usize>,
    /// Stop when there is nothing to do.
    #[arg(long)]
    once: bool,
}

/// How long to wait when there is nothing to do or the coordinator is away.
const IDLE: Duration = Duration::from_secs(5);
/// Before a task given back for trouble around it is tried again.
const TROUBLE_DELAY_S: u32 = 60;
/// Positions and weeks whose geo scores are kept (about 40 KB each).
const GEO_CACHE: usize = 500;

fn main() -> Result<(), Error> {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,ort=warn".into())).with_writer(std::io::stderr).init();
    let args = Args::parse();
    let stop = Arc::new(AtomicBool::new(false));
    for s in [signal_hook::consts::SIGINT, signal_hook::consts::SIGTERM] {
        // the second one ends the process at once
        signal_hook::flag::register_conditional_shutdown(s, 1, stop.clone())?;
        signal_hook::flag::register(s, stop.clone())?;
    }
    let api = Arc::new(Api::new(&args.server, &args.token)?);
    if !model::fetch_missing(&args.model_dir, || !stop.load(Ordering::SeqCst))? { return Ok(()); }
    let threads = args.threads.unwrap_or_else(|| std::thread::available_parallelism().map_or(4, |n| n.get()).saturating_sub(2).clamp(1, 8));
    let birdnet = BirdNet::load(&args.model_dir, threads).map_err(|e| format!("BirdNET model ({}): {e}", args.model_dir.display()))?;
    let request = ClaimRequest {
        worker: args.name.clone().unwrap_or_else(aw_catalog::machine_name),
        version: env!("CARGO_PKG_VERSION").into(),
        capabilities: vec![Capability { kind: "birdnet".into(), model: birdnet.model_id.clone(), has_geo: birdnet.has_geo() }],
    };
    tracing::info!("{} at {} with {} ({threads} threads)", request.worker, args.server, birdnet.model_id);
    let mut w = Worker { api, birdnet, geo: HashMap::new(), data_dir: args.data_dir, tmp: own_tmp_dir(&request.worker)?, stop };
    while !w.stopping() {
        match w.api.claim(&request) {
            Ok(Some(task)) => w.work(&task),
            Ok(None) if args.once => break,
            Ok(None) => w.pause(IDLE),
            Err(Failure::Later(e)) => { tracing::warn!("coordinator: {e}"); w.pause(IDLE) }
            Err(e) => return Err(format!("coordinator: {e}").into()),
        }
    }
    Ok(())
}

/// Folder for audio copies, emptied at the start: a worker that was killed could not remove its last copy.
fn own_tmp_dir(worker: &str) -> Result<PathBuf, Error> {
    let dir = std::env::temp_dir().join(format!("signavis-worker-{}", file_name(worker)));
    if dir.symlink_metadata().is_ok() { std::fs::remove_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?; }
    std::fs::create_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

/// A file name for a worker's name; no two workers get the same, also where upper and lower case are one.
fn file_name(worker: &str) -> String {
    worker.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() { c.to_string() } else { format!("_{:x}_", c as u32) }).collect()
}

struct Worker {
    api: Arc<Api>,
    birdnet: BirdNet,
    /// Geo scores per position (~100 m) and week.
    geo: HashMap<(i64, i64, u32), Vec<f32>>,
    data_dir: Option<PathBuf>,
    tmp: PathBuf,
    stop: Arc<AtomicBool>,
}

impl Drop for Worker {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.tmp); }
}

/// Why a recording has no result.
enum Trouble {
    /// The recording itself.
    Recording(String),
    /// Something around it: give the task back.
    Around(String),
    /// Shutting down, or the task is gone.
    Stopped,
}

/// The decoder's error, to tell it from those of the model.
#[derive(Debug)]
struct Undecodable(String);
impl std::fmt::Display for Undecodable { fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.0) } }
impl std::error::Error for Undecodable {}

impl Worker {
    fn stopping(&self) -> bool { self.stop.load(Ordering::SeqCst) }

    fn pause(&self, d: Duration) {
        let until = Instant::now() + d;
        while !self.stopping() && Instant::now() < until { std::thread::sleep(Duration::from_millis(200)); }
    }

    /// Work through a task; ends early when it is taken away, on shutdown and on trouble around the recordings.
    fn work(&mut self, task: &Task) {
        tracing::info!(task = task.id, job = task.job_id, "{} recordings", task.recordings.len());
        let beat = Heartbeat::start(self.api.clone(), task);
        let params: BirdnetParams = match serde_json::from_value(task.params.clone()) {
            Ok(p) => p,
            Err(e) => return self.give_back(task, &beat, Some(format!("params: {e}"))),
        };
        for rec in &task.recordings {
            let t = Instant::now();
            let outcome = match self.analyse(rec, &params, &beat.gone) {
                Ok(d) => { tracing::info!(recording = rec.id, "{}: {} detections in {:.1} s", rec.path, d.len(), t.elapsed().as_secs_f64()); Outcome::Detections(d) }
                Err(Trouble::Recording(e)) => { tracing::warn!(recording = rec.id, "{}: {e}", rec.path); Outcome::Error(e) }
                Err(Trouble::Around(e)) => { tracing::warn!(task = task.id, "given back: {e}"); return self.give_back(task, &beat, Some(e)); }
                Err(Trouble::Stopped) if beat.is_gone() => { tracing::info!(task = task.id, "{}", Failure::Gone); return; }
                Err(Trouble::Stopped) => return self.give_back(task, &beat, None),
            };
            let d = Delivery { lease: task.lease, recording_id: rec.id, outcome };
            loop {
                match self.api.deliver(task.id, &d) {
                    Ok(()) => break,
                    Err(Failure::Gone) => { tracing::info!(task = task.id, "{}", Failure::Gone); return; }
                    // The result took a while to compute: keep offering it until the lease is really lost.
                    Err(Failure::Later(e)) if !self.stopping() => { tracing::warn!("deliver: {e}"); self.pause(IDLE); }
                    Err(e) => { tracing::error!("deliver: {e}"); return self.give_back(task, &beat, Some(format!("deliver: {e}"))); }
                }
            }
        }
    }

    /// The lease is kept until the coordinator knows: one that runs out counts against the recording.
    fn give_back(&self, task: &Task, beat: &Heartbeat, reason: Option<String>) {
        let delay_seconds = if reason.is_some() { TROUBLE_DELAY_S } else { 0 };
        let release = Release { lease: task.lease, reason, delay_seconds };
        while let Err(e) = self.api.release(task.id, &release) {
            tracing::warn!("release: {e}");
            if !matches!(e, Failure::Later(_)) || self.stopping() || beat.is_gone() { return; }
            self.pause(IDLE);
        }
    }

    fn analyse(&mut self, rec: &Recording, p: &BirdnetParams, gone: &AtomicBool) -> Result<Vec<Detection>, Trouble> {
        if self.stopping() || gone.load(Ordering::SeqCst) { return Err(Trouble::Stopped); }
        let audio = self.fetch(rec, gone)?;
        // A shared folder can go away in the middle of a file; that says nothing about the recording.
        let broken = |e: String| if audio.still_there(rec.size) { Trouble::Recording(e) } else { Trouble::Around(format!("shared folder: {e}")) };
        let stream = MonoStream::open(audio.path()).map_err(broken)?;
        let sr = stream.sample_rate;
        let geo = match (rec.lat, rec.lon) {
            (Some(lat), Some(lon)) if p.use_geo && self.birdnet.has_geo() => {
                let week = rec.start_ms.map(|s| aw_birdnet::geo_week_at(s, rec.local_offset_min.unwrap_or(0) as i64));
                let key = ((lat * 1000.0).round() as i64, (lon * 1000.0).round() as i64, week.unwrap_or(0));
                if !self.geo.contains_key(&key) {
                    let scores = self.birdnet.geo_scores(lat as f32, lon as f32, week).map_err(|e| Trouble::Around(format!("geo model: {e}")))?;
                    if self.geo.len() >= GEO_CACHE { self.geo.clear(); }
                    self.geo.insert(key, scores);
                }
                self.geo.get(&key).cloned()
            }
            _ => None,
        };
        let o = aw_birdnet::Options { overlap: p.overlap, min_confidence: p.min_confidence, geo_threshold: if p.use_geo { p.geo_threshold } else { 0.0 }, batch: 8 };
        let stop = self.stop.clone();
        let found = self.birdnet.analyze_stream(stream.map(|c| c.map_err(Undecodable)), sr, geo.as_deref(), &o, || !stop.load(Ordering::SeqCst) && !gone.load(Ordering::SeqCst))
            .map_err(|e| match e.downcast::<Undecodable>() { Ok(e) => broken(e.0), Err(e) => Trouble::Around(format!("BirdNET: {e}")) })?
            .ok_or(Trouble::Stopped)?;
        let labels = self.birdnet.labels();
        Ok(found.into_iter().map(|d| Detection { t0: d.start, t1: d.end, f0: None, f1: None, class: labels[d.class].scientific.clone(), score: d.confidence as f64 }).collect())
    }

    /// The file in the shared folder if it is there and the right one, else a copy from the coordinator.
    fn fetch(&self, rec: &Recording, gone: &AtomicBool) -> Result<Audio, Trouble> {
        if let Some(p) = self.data_dir.as_ref().map(|d| d.join(&rec.path)).filter(|p| std::fs::metadata(p).is_ok_and(|m| m.len() as i64 == rec.size)) {
            return Ok(Audio::Shared(p));
        }
        let around = |e: std::io::Error| Trouble::Around(format!("temporary file: {e}"));
        // the ending tells the decoder the format
        let ending = Path::new(&rec.path).extension().and_then(|e| e.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
        let mut tmp = tempfile::Builder::new().suffix(&ending).tempfile_in(&self.tmp).map_err(around)?;
        match self.api.audio(rec.id, rec.size, tmp.as_file_mut(), || !self.stopping() && !gone.load(Ordering::SeqCst)) {
            Ok(()) => Ok(Audio::Copy(tmp)),
            Err(Failure::Stopped) => Err(Trouble::Stopped),
            Err(Failure::Later(e)) => Err(Trouble::Around(format!("audio: {e}"))),
            Err(e) => Err(Trouble::Recording(format!("audio: {e}"))),
        }
    }
}

enum Audio { Shared(PathBuf), Copy(tempfile::NamedTempFile) }
impl Audio {
    fn path(&self) -> &Path { match self { Self::Shared(p) => p, Self::Copy(t) => t.path() } }
    fn still_there(&self, size: i64) -> bool { std::fs::metadata(self.path()).is_ok_and(|m| m.len() as i64 == size) }
}

/// Renews a lease in the background while a long recording is computed.
struct Heartbeat { gone: Arc<AtomicBool>, end: Arc<(Mutex<bool>, Condvar)>, thread: Option<std::thread::JoinHandle<()>> }

impl Heartbeat {
    fn start(api: Arc<Api>, task: &Task) -> Self {
        let (gone, end) = (Arc::new(AtomicBool::new(false)), Arc::new((Mutex::new(false), Condvar::new())));
        let (id, lease, every) = (task.id, task.lease, Duration::from_secs((task.lease_seconds as u64 / 4).max(1)));
        let thread = std::thread::spawn({
            let (gone, end) = (gone.clone(), end.clone());
            move || loop {
                let Ok(ended) = end.0.lock() else { return };
                match end.1.wait_timeout_while(ended, every, |e| !*e) { Ok((e, _)) if !*e => {} _ => return }
                match api.heartbeat(id, lease) {
                    Ok(()) => {}
                    Err(Failure::Later(e)) => tracing::warn!("heartbeat: {e}"),
                    Err(_) => { gone.store(true, Ordering::SeqCst); return; }
                }
            }
        });
        Self { gone, end, thread: Some(thread) }
    }
    fn is_gone(&self) -> bool { self.gone.load(Ordering::SeqCst) }
}

impl Drop for Heartbeat {
    fn drop(&mut self) {
        if let Ok(mut e) = self.end.0.lock() { *e = true; }
        self.end.1.notify_all();
        if let Some(t) = self.thread.take() { let _ = t.join(); }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_worker_name_has_its_own_folder() {
        let names = ["lab-1", "lab_1", "lab 1", "Lab-1", "lab_2d_1", "lab1"].map(super::file_name);
        for (i, a) in names.iter().enumerate() {
            assert!(names[i + 1..].iter().all(|b| !a.eq_ignore_ascii_case(b)), "{a}");
            assert!(a.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));
        }
    }
}
