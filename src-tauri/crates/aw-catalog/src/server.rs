//! Copy of a project on a SignaVis server (`server/`) in the catalog of a Lite project.
//!
//! Recordings, sites, recorders, runs and their detections are copied, so that every view works as for
//! recordings of this computer. Audio stays on the server's file share: it is read there directly if the
//! same folder can be reached from here (`mount`), else pieces or whole files are fetched when needed
//! ([`place`]).
//!
//! The server is right about what it knows, but only speaks up when it changes: a row is written again
//! only if the server's row differs from the one seen last, so edits made here stay. Rows are matched by
//! `uid`. Runs have the same key on both sides: what the server computed is not computed here again, and
//! results computed here are not replaced.

use crate::{Catalog, Result, new_uid, now_ms, runs, sources};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// Audio fetched from servers, below the project folder; one folder per root.
pub const CACHE_DIR: &str = ".signavis/server";
const PAGE: usize = 1000;
const COVERAGE_PAGE: usize = 50_000;
/// Recordings per request for results; the server takes up to 200.
const RESULTS: usize = 50;

/// Condition on `asset`: files that this computer checks itself. The server reads headers and hashes of its own.
pub(crate) const LOCAL_ONLY: &str = "root_id NOT IN (SELECT root_id FROM server_root)";

/// The server's interface, `path` below `/api/v1`. Implemented with the HTTP client of the app.
pub trait Remote {
    fn get(&self, path: &str) -> Result<Vec<u8>>;
    fn post(&self, path: &str, body: &serde_json::Value) -> Result<Vec<u8>>;
}

fn read<T: DeserializeOwned>(body: Vec<u8>) -> Result<T> {
    serde_json::from_slice(&body).map_err(|e| format!("The server's answer is not understood ({e}). Is it a SignaVis server of the same version?").into())
}

// ── What the server says ─────────────────────────────────────────────────

/// `GET /projects/{id}/state`
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub id: i64,
    pub uid: String,
    pub name: String,
    pub roots: Vec<RemoteRoot>,
    pub sites: Vec<RemoteSite>,
    pub devices: Vec<RemoteDevice>,
    /// Changes whenever a recording does; begins with their number.
    pub recordings: String,
    pub runs: Vec<RemoteRun>,
    pub open_jobs: i64,
}
#[derive(Debug, Clone, Deserialize)]
pub struct RemoteRoot { pub id: i64, pub uid: String, pub name: String, pub path: String }
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSite { pub id: i64, pub uid: String, pub name: String, pub lat: Option<f64>, pub lon: Option<f64>, pub elevation: Option<f64>, pub notes: Option<String> }
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteDevice { pub id: i64, pub uid: String, pub name: String, pub model: Option<String>, pub serial: Option<String>, pub notes: Option<String> }
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRun {
    pub id: i64, pub uid: String, pub kind: String, pub model: String, pub model_version: Option<String>, pub params_json: String,
    pub created_at: i64, pub stamp: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteRecording {
    id: i64, uid: String, root: i64, path: String, size: i64, mtime: i64, quick_hash: Option<String>,
    duration_s: Option<f64>, sample_rate: Option<i64>, channels: Option<i64>,
    start_ms: Option<i64>, local_offset_min: Option<i64>, header_offset_min: Option<i64>, wall_ms: Option<i64>, tz: Option<String>,
    site: Option<i64>, device: Option<i64>, lat: Option<f64>, lon: Option<f64>, alt: Option<f64>, header_error: Option<String>,
    /// key, value, origin
    meta: Vec<(String, String, String)>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteResults { recording: i64, done_at: i64, lat: Option<f64>, lon: Option<f64>, start_ms: Option<i64>, local_offset_min: Option<i64>, detections: Vec<runs::Det> }

fn stamp_of(v: &impl Serialize) -> String {
    format!("{:016x}", xxhash_rust::xxh3::xxh3_64(&serde_json::to_vec(v).unwrap_or_default()))
}

// ── Links ────────────────────────────────────────────────────────────────

/// A project on a server that this catalog follows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub id: i64,
    pub address: String,
    /// Id and name of the project on the server.
    pub project: i64,
    pub name: String,
    /// Off: recordings and results stay, nothing is fetched any more.
    pub active: bool,
    /// The server's data folder as this computer sees it, if it does.
    pub mount: Option<String>,
    pub recordings: i64,
    pub last_sync_ms: Option<i64>,
    pub last_error: Option<String>,
}

pub fn links(cat: &Catalog, machine: &str) -> Result<Vec<Link>> {
    let mut st = cat.conn.prepare(
        "SELECT id, address, project, name, active, mounts_json, (SELECT COUNT(*) FROM server_recording x WHERE x.link_id = l.id), last_sync_ms, last_error
         FROM server_link l ORDER BY id")?;
    let v = st.query_map([], |r| Ok(Link {
        id: r.get(0)?, address: r.get(1)?, project: r.get(2)?, name: r.get(3)?, active: r.get(4)?,
        mount: mounts(&r.get::<_, String>(5)?).remove(machine), recordings: r.get(6)?, last_sync_ms: r.get(7)?, last_error: r.get(8)?,
    }))?.collect::<std::result::Result<_, _>>()?;
    Ok(v)
}
pub fn link(cat: &Catalog, id: i64, machine: &str) -> Result<Link> {
    links(cat, machine)?.into_iter().find(|l| l.id == id).ok_or_else(|| "this server project is no longer connected".into())
}

fn mounts(json: &str) -> BTreeMap<String, String> { serde_json::from_str(json).unwrap_or_default() }

/// Follow the project `state` of the server at `address`; one followed before continues where it was.
/// `mount`: the server's data folder on this computer (`machine`).
pub fn connect(cat: &Catalog, address: &str, state: &State, mount: Option<&str>, machine: &str) -> Result<i64> {
    if let Some(dir) = mount {
        if !state.roots.is_empty() && !state.roots.iter().any(|r| Path::new(dir).join(&r.path).is_dir()) {
            return Err(format!("{dir} is not the server's data folder: “{}” is not in it.", state.roots[0].path).into());
        }
    }
    let known: Option<(i64, String)> = cat.conn.query_row("SELECT id, mounts_json FROM server_link WHERE project_uid = ?1", [&state.uid], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let mut m = known.as_ref().map(|k| mounts(&k.1)).unwrap_or_default();
    match mount { Some(d) => { m.insert(machine.into(), d.into()); } None => { m.remove(machine); } }
    let m = serde_json::to_string(&m)?;
    if let Some((id, _)) = known {
        cat.conn.execute("UPDATE server_link SET address = ?2, project = ?3, name = ?4, mounts_json = ?5, active = 1, last_error = NULL WHERE id = ?1",
            params![id, address, state.id, state.name, m])?;
        // connecting again also brings back runs that were deleted here
        cat.conn.execute("DELETE FROM server_run WHERE link_id = ?1 AND run_id IS NULL", [id])?;
        return Ok(id);
    }
    cat.conn.execute("INSERT INTO server_link(address, project, project_uid, name, mounts_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![address, state.id, state.uid, state.name, m, now_ms()])?;
    Ok(cat.conn.last_insert_rowid())
}

/// Stop following; what was copied stays.
pub fn disconnect(cat: &Catalog, link: i64) -> Result<()> {
    cat.conn.execute("UPDATE server_link SET active = 0 WHERE id = ?1", [link])?;
    Ok(())
}

pub fn mark(cat: &Catalog, link: i64, error: Option<&str>) -> Result<()> {
    cat.conn.execute("UPDATE server_link SET last_error = ?2, last_sync_ms = CASE WHEN ?2 IS NULL THEN ?3 ELSE last_sync_ms END WHERE id = ?1", params![link, error, now_ms()])?;
    cat.conn.execute("UPDATE source SET last_run_ms = ?3, last_error = ?2 WHERE root_id IN (SELECT root_id FROM server_root WHERE link_id = ?1)", params![link, error, now_ms()])?;
    Ok(())
}

// ── Audio ────────────────────────────────────────────────────────────────

/// Where the audio of a recording is.
#[derive(Debug, Clone, PartialEq)]
pub enum Place {
    /// On this computer (or a drive of it): read it there. It may turn out to be missing.
    Here(PathBuf),
    /// On the server, as recording `recording` there. `keep`: where a fetched file goes; None if the
    /// files should be read from a mounted folder, which is not there right now.
    Server { address: String, recording: i64, size: i64, keep: Option<PathBuf> },
    Nowhere,
}

pub fn place(cat: &Catalog, recording_id: i64, machine: &str) -> Result<Place> {
    let path = crate::recording_path(cat, recording_id, machine)?;
    let remote: Option<(String, bool, i64, i64, String)> = cat.conn.query_row(
        "SELECT l.address, l.active, x.remote_id, a.size, l.mounts_json FROM server_recording x JOIN server_link l ON l.id = x.link_id
         JOIN recording r ON r.id = x.recording_id JOIN asset a ON a.id = r.asset_id WHERE x.recording_id = ?1", [recording_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).optional()?;
    Ok(match (path, remote) {
        (Some(p), Some((address, active, recording, size, m))) if !p.is_file() => match active {
            true => Place::Server { address, recording, size, keep: (!mounts(&m).contains_key(machine)).then_some(p) },
            false => Place::Nowhere,
        },
        (Some(p), _) => Place::Here(p),
        (None, Some((address, true, recording, size, _))) => Place::Server { address, recording, size, keep: None },
        (None, _) => Place::Nowhere,
    })
}

/// Ids on the servers of those of `ids` that are there, by link.
pub fn remote_ids(cat: &Catalog, ids: &[i64]) -> Result<HashMap<i64, Vec<i64>>> {
    let mut st = cat.conn.prepare_cached("SELECT x.link_id, x.remote_id FROM server_recording x JOIN recording r ON r.id = x.recording_id JOIN asset a ON a.id = r.asset_id
                                          WHERE x.recording_id = ?1 AND a.status != 'missing'")?;
    let mut out: HashMap<i64, Vec<i64>> = HashMap::new();
    for id in ids { if let Some((l, r)) = st.query_row([id], |r| Ok((r.get(0)?, r.get(1)?))).optional()? { out.entry(l).or_default().push(r); } }
    Ok(out)
}

/// A path from the server that cannot lead out of the folder it is put into.
fn is_safe(rel: &str) -> bool {
    !rel.is_empty() && !rel.contains('\\') && Path::new(rel).components().all(|c| matches!(c, Component::Normal(_)))
}

/// Folders with fetched audio of a link.
pub fn cache_dirs(cat: &Catalog, link: i64, project_dir: &Path) -> Result<Vec<PathBuf>> {
    let mut st = cat.conn.prepare("SELECT o.uid FROM server_root x JOIN root o ON o.id = x.root_id WHERE x.link_id = ?1")?;
    let v = st.query_map([link], |r| Ok(project_dir.join(CACHE_DIR).join(r.get::<_, String>(0)?)))?.collect::<std::result::Result<_, _>>()?;
    Ok(v)
}

// ── Copying ──────────────────────────────────────────────────────────────

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub new: usize,
    pub changed: usize,
    /// No longer on the server's share; kept here.
    pub missing: usize,
    /// Left out: their names cannot be a file on this computer.
    pub refused: usize,
    /// Recordings whose results were copied, and the detections in them.
    pub results: usize,
    pub detections: usize,
    /// Recordings whose results the server has dropped.
    pub dropped: usize,
    /// Jobs waiting or running on the server.
    pub open_jobs: i64,
    pub cancelled: bool,
}
impl Report {
    pub fn is_empty(&self) -> bool { self.new + self.changed + self.missing + self.results + self.dropped == 0 }
}

/// How far a copy is: `what` is "recordings" or "results".
#[derive(Debug, Clone, Serialize)]
pub struct Step { pub what: &'static str, pub done: usize, pub total: usize }

pub struct Sync<'a> {
    pub cat: &'a Mutex<Catalog>,
    pub link: i64,
    pub remote: &'a dyn Remote,
    pub project_dir: &'a Path,
    pub machine: &'a str,
    pub cancel: &'a AtomicBool,
}

impl Sync<'_> {
    /// Bring the copy up to date. The catalog is locked for one page at a time, never while the server
    /// answers. Interrupted, the next one goes on from what is there.
    pub fn run(&self, progress: &mut dyn FnMut(Step)) -> Result<Report> {
        let (project, uid, stamp): (i64, String, Option<String>) = self.with(|c| Ok(c.conn.query_row(
            "SELECT project, project_uid, recordings_stamp FROM server_link WHERE id = ?1", [self.link], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?))?;
        let state: State = read(self.remote.get(&format!("/projects/{project}/state"))?)?;
        if state.uid != uid { return Err("The server has another project under this number now: connect again.".into()); }
        let mut rep = Report { open_jobs: state.open_jobs, ..Default::default() };
        let frame = self.with(|c| self.frame(c, &state))?;
        if stamp.as_deref() != Some(&state.recordings) && !self.recordings(&state, frame, &mut rep, progress)? { return Ok(Report { cancelled: true, ..rep }); }
        for run in &state.runs {
            if !self.results(run, &mut rep, progress)? { return Ok(Report { cancelled: true, ..rep }); }
        }
        Ok(rep)
    }

    fn with<T>(&self, f: impl FnOnce(&mut Catalog) -> Result<T>) -> Result<T> { f(&mut *self.cat.lock().map_err(|e| e.to_string())?) }
    fn stopped(&self) -> bool { self.cancel.load(Ordering::SeqCst) }

    /// Folders, and what changed about sites and recorders known here.
    fn frame(&self, cat: &mut Catalog, state: &State) -> Result<Frame> {
        let tx = cat.conn.transaction()?;
        let mount = mounts(&tx.query_row("SELECT mounts_json FROM server_link WHERE id = ?1", [self.link], |r| r.get::<_, String>(0))?).remove(self.machine);
        tx.execute("UPDATE server_link SET name = ?2 WHERE id = ?1", params![self.link, state.name])?;
        let mut frame = Frame { link: self.link, run_key: new_uid(), roots: HashMap::new(), sites: state.sites.iter().map(|s| (s.id, s.clone())).collect(),
            devices: state.devices.iter().map(|d| (d.id, d.clone())).collect(), used_devices: HashSet::new() };
        for r in &state.roots {
            if !r.path.is_empty() && !is_safe(&r.path) { return Err(format!("folder of the server refused: {}", r.path).into()); }
            let id = match tx.query_row("SELECT root_id FROM server_root WHERE link_id = ?1 AND remote_id = ?2", [self.link, r.id], |x| x.get(0)).optional()? {
                Some(id) => id,
                None => {
                    let id = insert_root(&tx, &r.uid, &format!("{}: {}", state.name, r.name))?;
                    tx.execute("INSERT INTO server_root(root_id, link_id, remote_id) VALUES (?1, ?2, ?3)", [id, self.link, r.id])?;
                    id
                }
            };
            let uid: String = tx.query_row("SELECT uid FROM root WHERE id = ?1", [id], |x| x.get(0))?;
            let (kind, dir) = match &mount {
                Some(m) => ("referenced", Path::new(m).join(&r.path)),
                None => ("managed", self.project_dir.join(CACHE_DIR).join(uid)),
            };
            tx.execute("UPDATE root SET kind = ?2 WHERE id = ?1", params![id, kind])?;
            tx.execute("INSERT OR REPLACE INTO root_location(root_id, machine, path) VALUES (?1, ?2, ?3)", params![id, self.machine, dir.to_string_lossy()])?;
            let name: String = tx.query_row("SELECT name FROM root WHERE id = ?1", [id], |x| x.get(0))?;
            let source = sources::ensure(&tx, id, sources::Kind::Server, "server", &name, None)?;
            frame.roots.insert(r.id, Root { id, source, batch: None, cache: mount.is_none().then_some(dir) });
        }
        for s in &state.sites { frame.refresh_site(&tx, s)?; }
        for d in &state.devices { frame.refresh_device(&tx, d)?; }
        tx.commit()?;
        Ok(frame)
    }

    /// All recordings, page by page. False: cancelled.
    fn recordings(&self, state: &State, mut frame: Frame, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<bool> {
        let total = state.recordings.split(':').next().and_then(|n| n.parse().ok()).unwrap_or(0);
        let (mut after, mut seen) = (0i64, HashSet::new());
        loop {
            if self.stopped() { return Ok(false); }
            progress(Step { what: "recordings", done: seen.len().min(total), total });
            let page: Vec<RemoteRecording> = read(self.remote.get(&format!("/projects/{}/recordings?meta=true&limit={PAGE}&after={after}", state.id))?)?;
            let Some(last) = page.last() else { break };
            after = last.id;
            self.with(|c| {
                let tx = c.conn.transaction()?;
                for r in &page {
                    match frame.put(&tx, r)? { Put::New => rep.new += 1, Put::Changed => rep.changed += 1, Put::Refused => rep.refused += 1, Put::Same => {} }
                    seen.insert(r.id);
                }
                tx.commit()?;
                Ok(())
            })?;
            if page.len() < PAGE { break; }
        }
        self.with(|c| {
            let tx = c.conn.transaction()?;
            let known: Vec<(i64, i64)> = tx.prepare("SELECT x.remote_id, r.asset_id FROM server_recording x JOIN recording r ON r.id = x.recording_id JOIN asset a ON a.id = r.asset_id
                                                    WHERE x.link_id = ?1 AND a.status != 'missing'")?
                .query_map([self.link], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
            for (_, asset) in known.iter().filter(|(remote, _)| !seen.contains(remote)) {
                rep.missing += tx.execute("UPDATE asset SET status = 'missing' WHERE id = ?1", [asset])?;
            }
            tx.execute("UPDATE server_link SET recordings_stamp = ?2 WHERE id = ?1", params![self.link, state.recordings])?;
            tx.commit()?;
            // Clock periods set here for a recorder also hold for its new recordings.
            let mut used: Vec<i64> = frame.used_devices.iter().copied().collect();
            used.sort_unstable();
            crate::clock::reapply_device_clocks(c, &used)
        })?;
        Ok(true)
    }

    /// Results of one run that changed. False: cancelled.
    fn results(&self, run: &RemoteRun, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<bool> {
        let known: Option<(Option<i64>, Option<String>)> = self.with(|c| Ok(c.conn.query_row(
            "SELECT run_id, stamp FROM server_run WHERE link_id = ?1 AND remote_id = ?2", [self.link, run.id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?))?;
        match &known {
            Some((None, _)) => return Ok(true),   // deleted here
            Some((_, Some(s))) if *s == run.stamp => return Ok(true),
            _ => {}
        }
        let mut there: HashMap<i64, i64> = HashMap::new();
        let mut after = 0i64;
        loop {
            if self.stopped() { return Ok(false); }
            let page: Vec<(i64, i64)> = read(self.remote.get(&format!("/runs/{}/coverage?limit={COVERAGE_PAGE}&after={after}", run.id))?)?;
            let n = page.len();
            if let Some(l) = page.last() { after = l.0; }
            there.extend(page);
            if n < COVERAGE_PAGE { break; }
        }
        let (run_id, todo, ids) = self.with(|c| {
            let tx = c.conn.transaction()?;
            let run_id = match known.and_then(|k| k.0) {
                Some(id) => id,
                None => {
                    tx.execute("INSERT OR IGNORE INTO run(uid, kind, model, model_version, params_json, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6)",
                        params![run.uid, run.kind, run.model, run.model_version, run.params_json, run.created_at])?;
                    let id = tx.query_row("SELECT id FROM run WHERE uid = ?1", [&run.uid], |r| r.get(0))?;
                    tx.execute("INSERT INTO server_run(link_id, remote_id, run_id) VALUES (?1, ?2, ?3)", [self.link, run.id, id])?;
                    id
                }
            };
            // recording there → here, whether it has results of this run here, and since when on the server
            type Row = (i64, i64, bool, Option<i64>);
            let rows: Vec<Row> = tx.prepare("SELECT x.remote_id, x.recording_id, v.run_id IS NOT NULL, v.server_done_at FROM server_recording x
                                             LEFT JOIN run_coverage v ON v.run_id = ?2 AND v.recording_id = x.recording_id WHERE x.link_id = ?1")?
                .query_map([self.link, run_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<std::result::Result<_, _>>()?;
            let mut todo = Vec::new();
            let mut ids = HashMap::new();
            for (remote, here, has, since) in rows {
                match there.remove(&remote) {
                    Some(t) if !has || since.is_some_and(|s| s != t) => { todo.push(remote); ids.insert(remote, here); }
                    None if since.is_some() => {
                        runs::drop_detections(&tx, run_id, here, runs::last_detection_id(&tx)?)?;
                        rep.dropped += tx.execute("DELETE FROM run_coverage WHERE run_id = ?1 AND recording_id = ?2", [run_id, here])?;
                    }
                    _ => {}   // same as before, or computed here
                }
            }
            tx.commit()?;
            // Left in `there`: recordings that came after the list was read. Their results change the stamp, too.
            Ok((run_id, todo, ids))
        })?;
        for (i, part) in todo.chunks(RESULTS).enumerate() {
            if self.stopped() { return Ok(false); }
            progress(Step { what: "results", done: i * RESULTS, total: todo.len() });
            let found: Vec<RemoteResults> = read(self.remote.post(&format!("/runs/{}/results", run.id), &serde_json::json!({ "recordings": part }))?)?;
            self.with(|c| {
                let tx = c.conn.transaction()?;
                for r in &found {
                    let Some(&here) = ids.get(&r.recording) else { continue };
                    // where the recording is there, which can differ from here
                    let place = runs::RecTarget { id: here, start_ms: r.start_ms, local_offset_min: r.local_offset_min, lat: r.lat, lon: r.lon }.place();
                    runs::put_results(&tx, run_id, here, &r.detections, Some(&place), Some(r.done_at))?;
                    rep.results += 1;
                    rep.detections += r.detections.len();
                }
                tx.commit()?;
                Ok(())
            })?;
        }
        self.with(|c| { c.conn.execute("UPDATE server_run SET stamp = ?3 WHERE link_id = ?1 AND remote_id = ?2", params![self.link, run.id, run.stamp])?; Ok(()) })?;
        Ok(true)
    }
}

/// Root under this name, or with a number behind it if the name is taken.
fn insert_root(conn: &Connection, uid: &str, name: &str) -> Result<i64> {
    if let Some(id) = conn.query_row("SELECT id FROM root WHERE uid = ?1", [uid], |r| r.get(0)).optional()? { return Ok(id); }
    for i in 1.. {
        let n = if i == 1 { name.to_string() } else { format!("{name} ({i})") };
        if conn.execute("INSERT OR IGNORE INTO root(uid, name, kind) VALUES (?1, ?2, 'managed')", params![uid, n])? == 1 { break; }
    }
    Ok(conn.last_insert_rowid())
}

struct Root { id: i64, source: i64, batch: Option<i64>, cache: Option<PathBuf> }
enum Put { New, Changed, Same, Refused }

/// The surroundings of recordings, server ids to local ones.
struct Frame {
    link: i64,
    /// Same for all import batches of this copy.
    run_key: String,
    roots: HashMap<i64, Root>,
    sites: HashMap<i64, RemoteSite>,
    devices: HashMap<i64, RemoteDevice>,
    used_devices: HashSet<i64>,
}

impl Frame {
    /// Local id and last seen state of a site or recorder.
    fn known(&self, conn: &Connection, table: &str, remote: i64) -> Result<Option<(i64, String)>> {
        Ok(conn.prepare_cached(&format!("SELECT {table}_id, stamp FROM server_{table} WHERE link_id = ?1 AND remote_id = ?2"))?
            .query_row([self.link, remote], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
    }

    fn refresh_site(&self, conn: &Connection, s: &RemoteSite) -> Result<()> {
        let stamp = stamp_of(s);
        let Some((id, old)) = self.known(conn, "site", s.id)? else { return Ok(()) };
        if old == stamp { return Ok(()); }
        conn.execute("UPDATE site SET lat = COALESCE(?2, lat), lon = COALESCE(?3, lon), elevation = COALESCE(?4, elevation), notes = COALESCE(?5, notes) WHERE id = ?1",
            params![id, s.lat, s.lon, s.elevation, s.notes])?;
        conn.execute("UPDATE server_site SET stamp = ?3 WHERE link_id = ?1 AND remote_id = ?2", params![self.link, s.id, stamp])?;
        Ok(())
    }
    fn refresh_device(&self, conn: &Connection, d: &RemoteDevice) -> Result<()> {
        let stamp = stamp_of(d);
        let Some((id, old)) = self.known(conn, "device", d.id)? else { return Ok(()) };
        if old == stamp { return Ok(()); }
        conn.execute("UPDATE device SET model = COALESCE(?2, model), serial = COALESCE(?3, serial), notes = COALESCE(?4, notes) WHERE id = ?1", params![id, d.model, d.serial, d.notes])?;
        conn.execute("UPDATE server_device SET stamp = ?3 WHERE link_id = ?1 AND remote_id = ?2", params![self.link, d.id, stamp])?;
        Ok(())
    }

    /// Local site or recorder: the one linked before, else one of the same uid or name, else a new one. Names
    /// mean the same place across sources, as in every import; what is filled in here stays.
    fn local(&self, conn: &Connection, table: &str, remote: i64, uid: &str, name: &str) -> Result<(i64, bool)> {
        if let Some((id, _)) = self.known(conn, table, remote)? { return Ok((id, false)); }
        let found: Option<i64> = conn.query_row(&format!("SELECT id FROM {table} WHERE uid = ?1 OR name = ?2 ORDER BY uid = ?1 DESC LIMIT 1"), params![uid, name], |r| r.get(0)).optional()?;
        let id = match found {
            Some(id) => id,
            None => { conn.execute(&format!("INSERT INTO {table}(uid, name) VALUES (?1, ?2)"), params![uid, name])?; conn.last_insert_rowid() }
        };
        conn.execute(&format!("INSERT INTO server_{table}(link_id, remote_id, {table}_id, stamp) VALUES (?1, ?2, ?3, '')"), [self.link, remote, id])?;
        Ok((id, true))
    }
    fn site(&self, conn: &Connection, remote: Option<i64>) -> Result<Option<i64>> {
        let Some(s) = remote.and_then(|r| self.sites.get(&r)) else { return Ok(None) };
        let (id, new) = self.local(conn, "site", s.id, &s.uid, &s.name)?;
        if new {
            // a pair: never one coordinate from here and one from there
            conn.execute("UPDATE site SET lat = ?2, lon = ?3 WHERE id = ?1 AND (lat IS NULL OR lon IS NULL)", params![id, s.lat, s.lon])?;
            conn.execute("UPDATE site SET elevation = COALESCE(elevation, ?2), notes = COALESCE(notes, ?3) WHERE id = ?1", params![id, s.elevation, s.notes])?;
            conn.execute("UPDATE server_site SET stamp = ?3 WHERE link_id = ?1 AND remote_id = ?2", params![self.link, s.id, stamp_of(s)])?;
        }
        Ok(Some(id))
    }
    fn device(&self, conn: &Connection, remote: Option<i64>) -> Result<Option<i64>> {
        let Some(d) = remote.and_then(|r| self.devices.get(&r)) else { return Ok(None) };
        let (id, new) = self.local(conn, "device", d.id, &d.uid, &d.name)?;
        if new {
            conn.execute("UPDATE device SET model = COALESCE(model, ?2), serial = COALESCE(serial, ?3), notes = COALESCE(notes, ?4) WHERE id = ?1", params![id, d.model, d.serial, d.notes])?;
            conn.execute("UPDATE server_device SET stamp = ?3 WHERE link_id = ?1 AND remote_id = ?2", params![self.link, d.id, stamp_of(d)])?;
        }
        Ok(Some(id))
    }

    fn put(&mut self, conn: &Connection, r: &RemoteRecording) -> Result<Put> {
        if !is_safe(&r.path) { return Ok(Put::Refused); }
        let stamp = stamp_of(r);
        let linked: Option<(i64, String)> = conn.prepare_cached("SELECT recording_id, stamp FROM server_recording WHERE link_id = ?1 AND remote_id = ?2")?
            .query_row([self.link, r.id], |x| Ok((x.get(0)?, x.get(1)?))).optional()?;
        if let Some((id, old)) = &linked {
            if *old == stamp {
                // back after it was missing
                let n = conn.prepare_cached("UPDATE asset SET status = 'ok' WHERE status = 'missing' AND id = (SELECT asset_id FROM recording WHERE id = ?1)")?.execute([id])?;
                return Ok(if n > 0 { Put::Changed } else { Put::Same });
            }
        }
        let (site, device) = (self.site(conn, r.site)?, self.device(conn, r.device)?);
        self.used_devices.extend(device);
        // The folder came after the state was read: the next time.
        let Some(root) = self.roots.get_mut(&r.root) else { return Ok(Put::Same) };
        let here = match &linked { Some((id, _)) => Some(*id), None => conn.query_row("SELECT id FROM recording WHERE uid = ?1", [&r.uid], |x| x.get(0)).optional()? };
        let (id, new) = match here {
            Some(id) => {
                let (asset, was): (i64, (i64, i64, Option<String>)) = conn.query_row("SELECT a.id, a.size, a.mtime, a.quick_hash FROM asset a JOIN recording r ON r.asset_id = a.id WHERE r.id = ?1", [id],
                    |x| Ok((x.get(0)?, (x.get(1)?, x.get(2)?, x.get(3)?))))?;
                // Hashes on both sides decide; a file whose date alone changed is still the same.
                let same = was.0 == r.size && match (&was.2, &r.quick_hash) { (Some(a), Some(b)) => a == b, _ => was.1 == r.mtime };
                if !same {
                    if let Some(dir) = &root.cache { let _ = std::fs::remove_file(dir.join(&r.path)); }
                    forget_audio(conn, id)?;
                }
                conn.execute("UPDATE asset SET rel_path = ?2, size = ?3, mtime = ?4, quick_hash = ?5, full_hash = CASE WHEN ?6 THEN full_hash END, status = 'ok' WHERE id = ?1",
                    params![asset, r.path, r.size, r.mtime, r.quick_hash, same])?;
                (id, false)
            }
            None => {
                let batch = match root.batch {
                    Some(b) => b,
                    None => {
                        conn.execute("INSERT INTO import_batch(uid, created_at, root_id, source, pattern, source_id, run_key) VALUES (?1, ?2, ?3, 'server', NULL, ?4, ?5)",
                            params![new_uid(), now_ms(), root.id, root.source, self.run_key])?;
                        *root.batch.insert(conn.last_insert_rowid())
                    }
                };
                conn.prepare_cached("INSERT INTO asset(uid, root_id, rel_path, size, mtime, quick_hash, import_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")?
                    .execute(params![new_uid(), root.id, r.path, r.size, r.mtime, r.quick_hash, batch])?;
                conn.prepare_cached("INSERT INTO recording(uid, asset_id, source) VALUES (?1, ?2, 'file')")?.execute(params![r.uid, conn.last_insert_rowid()])?;
                let id = conn.last_insert_rowid();
                conn.prepare_cached("INSERT INTO source_recording(source_id, recording_id, import_id, first_seen_ms) VALUES (?1, ?2, ?3, ?4)")?.execute(params![root.source, id, batch, now_ms()])?;
                conn.prepare_cached("UPDATE import_batch SET n_assets = n_assets + 1 WHERE id = ?1")?.execute([batch])?;
                (id, true)
            }
        };
        conn.prepare_cached(
            "UPDATE recording SET duration_s = ?2, sample_rate = ?3, channels = ?4, start_ms = ?5, local_offset_min = ?6, header_offset_min = ?7, wall_ms = ?8, tz = ?9,
               site_id = ?10, device_id = ?11 WHERE id = ?1")?
            .execute(params![id, r.duration_s, r.sample_rate, r.channels, r.start_ms, r.local_offset_min, r.header_offset_min, r.wall_ms, r.tz, site, device])?;
        // Positions set here by hand or from a track win.
        conn.prepare_cached("UPDATE recording SET lat = ?2, lon = ?3, alt = ?4, pos_origin = CASE WHEN ?2 IS NOT NULL THEN 'header' END WHERE id = ?1 AND (pos_origin IS NULL OR pos_origin = 'header')")?
            .execute(params![id, r.lat, r.lon, r.alt])?;
        conn.prepare_cached("DELETE FROM meta WHERE recording_id = ?1 AND origin IN ('pattern', 'header')")?.execute([id])?;
        {
            let mut ins = conn.prepare_cached("INSERT OR IGNORE INTO meta(recording_id, key, value, origin) VALUES (?1, ?2, ?3, ?4)")?;
            for (k, v, o) in &r.meta { ins.execute(params![id, k, v, o])?; }
            if let Some(e) = &r.header_error { ins.execute(params![id, "header:error", e, "header"])?; }
        }
        conn.prepare_cached("INSERT INTO server_recording(recording_id, link_id, remote_id, stamp) VALUES (?1, ?2, ?3, ?4)
                             ON CONFLICT(recording_id) DO UPDATE SET link_id = excluded.link_id, remote_id = excluded.remote_id, stamp = excluded.stamp")?
            .execute(params![id, self.link, r.id, stamp])?;
        Ok(if new { Put::New } else { Put::Changed })
    }
}

/// The file has other content now: what was computed from the old one is wrong, also what was computed here.
fn forget_audio(conn: &Connection, recording: i64) -> Result<()> {
    conn.execute("UPDATE label SET detection_id = NULL WHERE detection_id IN (SELECT id FROM detection WHERE recording_id = ?1)", [recording])?;
    for t in ["detection", "run_coverage", "thumb", "soundscape"] { conn.execute(&format!("DELETE FROM {t} WHERE recording_id = ?1"), [recording])?; }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::cell::RefCell;

    /// A server with one folder, whose answers the test sets.
    #[derive(Default)]
    struct Fake { site: RefCell<Value>, recs: RefCell<Vec<Value>>, results: RefCell<Vec<(i64, i64, Value)>>, asked: RefCell<Vec<String>> }

    impl Fake {
        fn rec(&self, id: i64, path: &str) {
            self.recs.borrow_mut().push(json!({"id": id, "uid": format!("r{id}"), "root": 1, "path": path, "size": 10, "mtime": 1, "quickHash": format!("h{id}"),
                "durationS": 60.0, "sampleRate": 48000, "channels": 1, "startMs": 1000 * id, "localOffsetMin": 60, "headerOffsetMin": null, "wallMs": 1000 * id + 3_600_000, "tz": "UTC+01:00",
                "site": 7, "device": null, "lat": null, "lon": null, "alt": null, "headerError": null, "meta": [["night", "1", "pattern"]]}));
        }
        fn result(&self, id: i64, done: i64, score: f64) {
            let mut r = self.results.borrow_mut();
            r.retain(|x| x.0 != id);
            r.push((id, done, json!([{"t0": 0.0, "t1": 3.0, "f0": null, "f1": null, "class": "Strix aluco", "score": score}])));
        }
    }
    impl Remote for Fake {
        fn get(&self, path: &str) -> Result<Vec<u8>> {
            self.asked.borrow_mut().push(path.into());
            let v = if path.ends_with("/state") {
                json!({"id": 3, "uid": "p", "name": "Owls", "roots": [{"id": 1, "uid": "o", "name": "NAS", "path": "rec"}], "sites": [*self.site.borrow()], "devices": [],
                    "recordings": format!("{}:{}", self.recs.borrow().len(), stamp_of(&*self.recs.borrow())), "openJobs": 0,
                    "runs": [{"id": 5, "uid": "run-1", "kind": "inference", "model": "BirdNET", "modelVersion": null, "paramsJson": "{\"geo\":0.03}", "createdAt": 9, "stamp": stamp_of(&*self.results.borrow())}]})
            } else if path.contains("/coverage") {
                json!(self.results.borrow().iter().map(|r| (r.0, r.1)).collect::<Vec<_>>())
            } else { json!(*self.recs.borrow()) };
            Ok(serde_json::to_vec(&v)?)
        }
        fn post(&self, _: &str, body: &Value) -> Result<Vec<u8>> {
            let ids: Vec<i64> = serde_json::from_value(body["recordings"].clone())?;
            Ok(serde_json::to_vec(&self.results.borrow().iter().filter(|r| ids.contains(&r.0)).map(|r| json!({"recording": r.0, "doneAt": r.1, "detections": r.2})).collect::<Vec<_>>())?)
        }
    }

    struct Copy { cat: Mutex<Catalog>, fake: Fake, link: i64, dir: PathBuf }
    impl Copy {
        fn new(cat: Catalog) -> Self {
            let fake = Fake::default();
            *fake.site.borrow_mut() = json!({"id": 7, "uid": "s", "name": "Moor", "lat": 51.0, "lon": 8.0, "elevation": null, "notes": null});
            fake.rec(1, "a.wav");
            fake.rec(2, "b.wav");
            fake.result(1, 100, 0.5);
            fake.result(2, 100, 0.6);
            let link = connect(&cat, "http://server", &read(fake.get("/state").unwrap()).unwrap(), None, "m").unwrap();
            Self { cat: Mutex::new(cat), fake, link, dir: std::env::temp_dir().join(format!("sv-copy-{}", new_uid())) }
        }
        fn sync(&self) -> Report {
            self.fake.asked.borrow_mut().clear();
            Sync { cat: &self.cat, link: self.link, remote: &self.fake, project_dir: &self.dir, machine: "m", cancel: &AtomicBool::new(false) }.run(&mut |_| {}).unwrap()
        }
        fn sql(&self, sql: &str) { self.cat.lock().unwrap().conn.execute_batch(sql).unwrap(); }
        fn get<T: rusqlite::types::FromSql>(&self, sql: &str) -> T { self.cat.lock().unwrap().conn.query_row(sql, [], |r| r.get(0)).unwrap() }
    }
    impl Drop for Copy { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); } }

    #[test]
    fn copies_once_and_then_only_what_changed() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        let r = c.sync();
        assert_eq!((r.new, r.changed, r.results, r.detections), (2, 0, 2, 2));
        assert_eq!(c.get::<String>("SELECT s.name || ' ' || s.lat || ' ' || r.start_ms || ' ' || o.name FROM recording r JOIN site s ON s.id = r.site_id JOIN asset a ON a.id = r.asset_id JOIN root o ON o.id = a.root_id WHERE r.uid = 'r1'"),
            "Moor 51.0 1000 Owls: NAS");
        assert!(c.sync().is_empty());
        assert_eq!(*c.fake.asked.borrow(), ["/projects/3/state"], "nothing changed: one small request");
        // the server computed one again
        c.fake.result(2, 200, 0.9);
        let r = c.sync();
        assert_eq!((r.results, r.new + r.changed), (1, 0));
        assert_eq!(c.get::<f64>("SELECT MAX(score) FROM detection"), 0.9);
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM detection"), 2);
        // and dropped one
        c.fake.results.borrow_mut().retain(|x| x.0 != 2);
        assert_eq!(c.sync().dropped, 1);
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM detection"), 1);
        // sources, for the Origin filter and "Last import"
        let s = &sources::list(&c.cat.lock().unwrap()).unwrap()[0];
        assert_eq!((s.kind.as_str(), s.recordings, s.last_import_recordings), ("server", 2, 2));
    }

    #[test]
    fn what_was_done_here_stays() {
        let cat = Catalog::open_in_memory().unwrap();
        cat.conn.execute_batch("INSERT INTO site(uid, name, lat, lon, habitat) VALUES ('mine', 'Moor', 50.0, 7.0, 'bog')").unwrap();
        let c = Copy::new(cat);
        c.sync();
        assert_eq!(c.get::<String>("SELECT group_concat(name || lat || habitat) FROM site"), "Moor50.0bog", "the site of this name, with its own position");
        // edits here, and a run computed here
        c.sql("UPDATE recording SET start_ms = 5 WHERE uid = 'r1'; UPDATE recording SET lat = 1.0, lon = 2.0, pos_origin = 'manual' WHERE uid = 'r2';
               INSERT INTO meta(recording_id, key, value, origin) SELECT id, 'weather', 'rain', 'manual' FROM recording;");
        let r2: i64 = c.get("SELECT id FROM recording WHERE uid = 'r2'");
        let run: i64 = c.get("SELECT id FROM run");
        runs::store_results(&mut c.cat.lock().unwrap(), run, r2, &[]).unwrap();
        c.fake.rec(3, "c.wav");
        c.fake.recs.borrow_mut()[1]["durationS"] = json!(61.0);
        c.fake.result(2, 300, 0.7);
        let r = c.sync();
        assert_eq!((r.new, r.changed, r.results), (1, 1, 0), "results computed here are not replaced");
        assert_eq!(c.get::<i64>("SELECT start_ms FROM recording WHERE uid = 'r1'"), 5);
        assert_eq!(c.get::<String>("SELECT duration_s || ' ' || lat || ' ' || (SELECT COUNT(*) FROM meta m WHERE m.recording_id = r.id) FROM recording r WHERE uid = 'r2'"), "61.0 1.0 2");
        // the server corrects the site: now it counts
        c.fake.site.borrow_mut()["lat"] = json!(52.5);
        c.sync();
        assert_eq!(c.get::<f64>("SELECT lat FROM site"), 52.5);
        // a run deleted here does not come back by itself, but by connecting again
        c.sql("DELETE FROM run");
        c.fake.result(1, 400, 0.7);
        assert_eq!(c.sync().results, 0);
        connect(&c.cat.lock().unwrap(), "http://server", &read(c.fake.get("/state").unwrap()).unwrap(), None, "m").unwrap();
        assert_eq!(c.sync().results, 2);
    }

    #[test]
    fn other_content_makes_everything_computed_from_it_void() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        let r1: i64 = c.get("SELECT id FROM recording WHERE uid = 'r1'");
        let kept = match place(&c.cat.lock().unwrap(), r1, "m").unwrap() { Place::Server { recording: 1, size: 10, keep: Some(p), .. } => p, p => panic!("{p:?}") };
        std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
        std::fs::write(&kept, b"0123456789").unwrap();
        assert_eq!(place(&c.cat.lock().unwrap(), r1, "m").unwrap(), Place::Here(kept.clone()));
        c.sql("INSERT INTO run(uid, kind, model, status, created_at) VALUES ('own', 'inference', 'x', 'done', 0);
               INSERT INTO run_coverage(run_id, recording_id) SELECT u.id, r.id FROM run u, recording r WHERE u.uid = 'own';");
        // touched only: the same file
        c.fake.recs.borrow_mut()[0]["mtime"] = json!(2);
        assert_eq!(c.sync().changed, 1);
        assert!(kept.exists());
        c.fake.recs.borrow_mut()[0]["quickHash"] = json!("other");
        c.sync();
        assert!(!kept.exists(), "the fetched file is outdated");
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM run_coverage v JOIN run u ON u.id = v.run_id WHERE u.uid = 'own'"), 1);
        // gone from the share: kept here, and back again
        let gone = c.fake.recs.borrow_mut().remove(0);
        assert_eq!(c.sync().missing, 1);
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM asset WHERE status = 'missing'"), 1);
        c.fake.recs.borrow_mut().insert(0, gone);
        assert_eq!(c.sync().changed, 1);
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM asset WHERE status = 'missing'"), 0);
        // disconnected: only what is here
        disconnect(&c.cat.lock().unwrap(), c.link).unwrap();
        assert_eq!(place(&c.cat.lock().unwrap(), r1, "m").unwrap(), Place::Nowhere);
    }

    #[test]
    fn names_that_lead_elsewhere_are_left_out() {
        for bad in ["../x.wav", "/etc/x", "a/../../x", "a\\..\\x", "", "./x"] { assert!(!is_safe(bad), "{bad}"); }
        assert!(is_safe("a b/ü.wav"));
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.fake.rec(3, "../../x.wav");
        let r = c.sync();
        assert_eq!((r.new, r.refused), (2, 1));
    }

    #[test]
    fn a_mounted_folder_is_read_directly() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        let nas = c.dir.join("nas");
        std::fs::create_dir_all(nas.join("rec")).unwrap();
        std::fs::write(nas.join("rec/a.wav"), b"x").unwrap();
        let state: State = read(c.fake.get("/state").unwrap()).unwrap();
        assert!(connect(&c.cat.lock().unwrap(), "http://server", &state, c.dir.to_str(), "m").is_err(), "not the server's folder");
        connect(&c.cat.lock().unwrap(), "http://server", &state, nas.to_str(), "m").unwrap();
        c.sync();
        let at = |uid: &str| { let id = c.get(&format!("SELECT id FROM recording WHERE uid = '{uid}'")); place(&c.cat.lock().unwrap(), id, "m").unwrap() };
        assert_eq!(at("r1"), Place::Here(nas.join("rec").join("a.wav")));
        assert!(matches!(at("r2"), Place::Server { keep: None, .. }), "nothing is ever written into the server's folder");
        assert!(crate::hash::hash_todo(&c.cat.lock().unwrap(), 1, crate::hash::HashKind::Full).unwrap().is_empty());
    }

    #[test]
    fn older_catalogs_take_servers_as_a_source() {
        let path = std::env::temp_dir().join(format!("sv-source-{}.sqlite", new_uid()));
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(&crate::SCHEMA.replace("'phones', 'server')", "'phones')")).unwrap();
            c.execute_batch("INSERT INTO root(id, uid, name, kind) VALUES (1, 'o', 'x', 'referenced'); INSERT INTO source(uid, root_id, kind, format, name, created_at) VALUES ('s', 1, 'folder', 'profile', 'x', 0);
                             INSERT INTO recording(uid, source) VALUES ('r', 'file'); INSERT INTO source_recording(source_id, recording_id, first_seen_ms) VALUES (1, 1, 0);").unwrap();
        }
        for _ in 0..2 {
            let c = Catalog::open(&path).unwrap();
            assert_eq!(sources::list(&c).unwrap()[0].recordings, 1, "origins survive");
            assert_eq!(crate::count(&c, "PRAGMA foreign_keys").unwrap(), 1);
            assert_eq!(crate::count(&c, "SELECT COUNT(*) FROM pragma_foreign_key_check").unwrap(), 0);
        }
        let c = Copy::new(Catalog::open(&path).unwrap());
        assert_eq!(c.sync().new, 2);
        drop(c);
        let _ = std::fs::remove_file(&path);
    }
}
