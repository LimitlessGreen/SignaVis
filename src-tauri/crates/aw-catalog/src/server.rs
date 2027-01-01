//! Copy of a project on a SignaVis server (`server/`) in the catalog of a Lite project.
//!
//! Recordings, sites, recorders, runs and their detections are copied, so that every view works as for
//! recordings of this computer. Audio stays on the server's file share: it is read there directly if the
//! same folder can be reached from here (`mount`), else pieces or whole files are fetched when needed
//! ([`place`]).
//!
//! The server is right about what it knows, but only speaks up when it changes: a row is written again
//! only if the server's row differs from the one seen last, so edits made here stay. Rows are matched by
//! `uid`. What is changed here about a site (position, elevation, notes) is sent to the server. Runs have the same key on both sides: what the server computed is not computed here again, and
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
/// The server gives a stamp for every this many ids of recordings.
pub const BLOCK: i64 = 1000;
const COVERAGE_PAGE: usize = 50_000;
/// Recordings per request for results; the server takes up to 200.
const RESULTS: usize = 50;

/// Condition on `asset`: files that this computer checks itself. The server reads headers and hashes of its own.
pub(crate) const LOCAL_ONLY: &str = "root_id NOT IN (SELECT root_id FROM server_root)";

/// The server's interface, `path` below `/api/v1`. Implemented with the HTTP client of the app.
pub trait Remote {
    fn get(&self, path: &str) -> Result<Vec<u8>>;
    fn post(&self, path: &str, body: &serde_json::Value) -> Result<Vec<u8>>;
    fn patch(&self, path: &str, body: &serde_json::Value) -> Result<Vec<u8>>;
}

pub(crate) fn read<T: DeserializeOwned>(body: Vec<u8>) -> Result<T> {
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

pub(crate) fn stamp_of(v: &impl Serialize) -> String {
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
    /// Own labels are shared with the others of the project.
    pub share_labels: bool,
    /// Own labels on its recordings.
    pub labels: i64,
}

pub fn links(cat: &Catalog, machine: &str) -> Result<Vec<Link>> {
    let mut st = cat.conn.prepare(
        "SELECT id, address, project, name, active, mounts_json, (SELECT COUNT(*) FROM server_recording x WHERE x.link_id = l.id), last_sync_ms, last_error, share_labels,
                (SELECT COUNT(*) FROM label b JOIN label_set e ON e.id = b.label_set_id AND e.uid = 'own' JOIN server_recording x ON x.recording_id = b.recording_id WHERE x.link_id = l.id)
         FROM server_link l ORDER BY id")?;
    let v = st.query_map([], |r| Ok(Link {
        id: r.get(0)?, address: r.get(1)?, project: r.get(2)?, name: r.get(3)?, active: r.get(4)?,
        mount: mounts(&r.get::<_, String>(5)?).remove(machine), recordings: r.get(6)?, last_sync_ms: r.get(7)?, last_error: r.get(8)?, share_labels: r.get(9)?, labels: r.get(10)?,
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
        // connecting again compares everything anew and also brings back runs that were deleted here
        cat.conn.execute("DELETE FROM server_run WHERE link_id = ?1 AND run_id IS NULL", [id])?;
        cat.conn.execute("DELETE FROM server_block WHERE link_id = ?1", [id])?;
        cat.conn.execute("UPDATE server_link SET recordings_stamp = NULL, labels_rev = 0, labels_seen = NULL WHERE id = ?1", [id])?;
        return Ok(id);
    }
    cat.conn.execute("INSERT INTO server_link(address, project, project_uid, name, mounts_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![address, state.id, state.uid, state.name, m, now_ms()])?;
    Ok(cat.conn.last_insert_rowid())
}

/// Share the own labels on recordings of this server project with everyone who does, or stop. What was
/// exchanged stays on both sides.
pub fn share_labels(cat: &Catalog, link: i64, on: bool) -> Result<()> {
    cat.conn.execute("UPDATE server_link SET share_labels = ?2, labels_seen = NULL WHERE id = ?1", params![link, on])?;
    Ok(())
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

/// Which file a recording has: where it lies, and what tells whether its content is still the same.
#[derive(Debug, Clone, PartialEq)]
pub struct Version { path: String, size: Option<i64>, mtime: Option<i64>, hash: Option<String> }
impl Version {
    /// Hashes on both sides decide; a file whose date alone changed is still the same.
    fn same_content(&self, o: &Self) -> bool {
        self.size == o.size && match (&self.hash, &o.hash) { (Some(a), Some(b)) => a == b, _ => self.mtime == o.mtime }
    }
}

/// None: a recording without a file.
pub fn version(cat: &Catalog, recording_id: i64) -> Result<Option<Version>> {
    Ok(cat.conn.prepare_cached("SELECT a.rel_path, a.size, a.mtime, a.quick_hash FROM asset a JOIN recording r ON r.asset_id = a.id WHERE r.id = ?1")?
        .query_row([recording_id], |r| Ok(Version { path: r.get(0)?, size: r.get(1)?, mtime: r.get(2)?, hash: r.get(3)? })).optional()?)
}

/// Is the file of a recording another one than when `then` was read? Reading it takes time, and the lock is not held meanwhile.
pub fn outdated(cat: &Catalog, recording_id: i64, then: &Option<Version>) -> Result<bool> {
    Ok(match (version(cat, recording_id)?, then) { (Some(a), Some(b)) => a.path != b.path || !a.same_content(b), (None, None) => false, _ => true })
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

/// A uid from the server that can name a folder: files are written there, and deleted with it.
fn is_name(uid: &str) -> bool { !uid.is_empty() && uid.len() <= 64 && uid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') }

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
    /// Those of them with other audio at their path now: what is shown of the old one has to go.
    pub replaced: Vec<Replaced>,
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
    /// Sites whose changes were sent to the server, and those that changed there.
    pub sites_sent: usize,
    pub sites_changed: usize,
    /// Labels sent, changed or deleted here by the server's news, and tied to detections that came after them.
    pub labels_sent: usize,
    pub labels_received: usize,
    pub labels_tied: usize,
    #[serde(skip)]
    pub(crate) overruled: usize,
    /// What the user should know: changes that were not taken over.
    pub notes: Vec<String>,
}
/// `path`: where its audio is on this computer, or comes to once it is fetched.
#[derive(Debug, Default, Clone, PartialEq, Serialize)]
pub struct Replaced { pub id: i64, pub path: Option<String> }

impl Report {
    pub fn is_empty(&self) -> bool { self.new + self.changed + self.missing + self.results + self.dropped + self.sites_sent + self.sites_changed + self.labels_sent + self.labels_received + self.labels_tied + self.notes.len() == 0 }
}

/// What is kept the same on both sides about a site. Names come from the folders.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct SiteValues { position: Option<(f64, f64)>, elevation: Option<f64>, notes: Option<String> }
impl SiteValues {
    fn there(s: &RemoteSite) -> Self { Self { position: s.lat.zip(s.lon), elevation: s.elevation, notes: s.notes.clone() } }
    fn here(conn: &Connection, id: i64) -> Result<Self> {
        Ok(conn.prepare_cached("SELECT lat, lon, elevation, notes FROM site WHERE id = ?1")?
            .query_row([id], |r| Ok(Self { position: r.get::<_, Option<f64>>(0)?.zip(r.get(1)?), elevation: r.get(2)?, notes: r.get(3)? }))?)
    }
    /// Those of these values that are not in `other`, as the server takes them.
    fn without(&self, other: &Self) -> serde_json::Map<String, serde_json::Value> {
        let mut m = serde_json::Map::new();
        if self.position != other.position {
            m.insert("lat".into(), self.position.map(|p| p.0).into());
            m.insert("lon".into(), self.position.map(|p| p.1).into());
        }
        if self.elevation != other.elevation { m.insert("elevation".into(), self.elevation.into()); }
        if self.notes != other.notes { m.insert("notes".into(), self.notes.clone().into()); }
        m
    }
}

/// One field of a site after both sides may have changed it since `seen` (there, here): the value
/// that holds now, and whether a change made here gives way.
fn settle<T: PartialEq + Clone>(there: &T, here: &T, seen: (&T, &T)) -> (T, bool) {
    match (there != seen.0, here != seen.1) {
        (true, changed_here) => (there.clone(), changed_here && here != there && here != seen.0),
        (false, _) => (here.clone(), false),
    }
}

/// How far a copy is: `what` is "recordings", "results" or "labels".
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
        let mut rep = Report::default();
        self.run_into(&mut rep, progress)?;
        Ok(rep)
    }

    /// As `run`; `rep` also says what was done before an error.
    pub fn run_into(&self, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<()> {
        let (project, uid, stamp): (i64, String, Option<String>) = self.with(|c| Ok(c.conn.query_row(
            "SELECT project, project_uid, recordings_stamp FROM server_link WHERE id = ?1", [self.link], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?))?;
        let state = || -> Result<State> { read(self.remote.get(&format!("/projects/{project}/state"))?) };
        let mut now = state()?;
        if now.uid != uid { return Err("The server has another project under this number now: connect again.".into()); }
        // A new position drops results there: look again.
        if self.send_sites(&now, rep)? { now = state()?; }
        let state = now;
        rep.open_jobs = state.open_jobs;
        let mut frame = self.with(|c| self.frame(c, &state, rep))?;
        if stamp.as_deref() != Some(&state.recordings) && !self.recordings(&state, &mut frame, rep, progress)? { rep.cancelled = true; return Ok(()); }
        for run in &state.runs {
            if !self.results(run, &frame.waiting, rep, progress)? { rep.cancelled = true; return Ok(()); }
        }
        // Last: labels are tied to detections.
        crate::share::exchange(self, rep, progress)
    }

    /// Only the labels, if they are shared: one small request when nothing has changed.
    pub fn labels(&self, progress: &mut dyn FnMut(Step)) -> Result<Report> {
        let mut rep = Report::default();
        self.labels_into(&mut rep, progress)?;
        Ok(rep)
    }

    /// As `labels`; `rep` also says what was done before an error.
    pub fn labels_into(&self, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<()> { crate::share::exchange(self, rep, progress) }

    pub(crate) fn with<T>(&self, f: impl FnOnce(&mut Catalog) -> Result<T>) -> Result<T> { f(&mut *self.cat.lock().map_err(|e| e.to_string())?) }
    pub(crate) fn stopped(&self) -> bool { self.cancel.load(Ordering::SeqCst) }

    /// Send what was changed here about sites since the last time. True: something was sent.
    fn send_sites(&self, state: &State, rep: &mut Report) -> Result<bool> {
        for s in &state.sites {
            let there = SiteValues::there(s);
            let todo = self.with(|c| {
                let known: Option<(i64, Option<String>, Option<String>)> = c.conn.query_row("SELECT site_id, there_json, here_json FROM server_site WHERE link_id = ?1 AND remote_id = ?2", [self.link, s.id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
                let Some((id, Some(t), Some(h))) = known else { return Ok(None) };
                let (seen_there, seen_here): (SiteValues, SiteValues) = (serde_json::from_str(&t)?, serde_json::from_str(&h)?);
                let here = SiteValues::here(&c.conn, id)?;
                // Only what changed here and not there; the rest is settled when the server's values are taken over.
                let mut send = there.clone();
                if here.position != seen_here.position && there.position == seen_there.position { send.position = here.position; }
                if here.elevation != seen_here.elevation && there.elevation == seen_there.elevation { send.elevation = here.elevation; }
                if here.notes != seen_here.notes && there.notes == seen_there.notes { send.notes = here.notes; }
                Ok((send != there).then_some((id, send)))
            })?;
            let Some((id, send)) = todo else { continue };
            let mut body = send.without(&there);
            body.insert("was".into(), there.without(&send).into());
            if let Err(e) = self.remote.patch(&format!("/sites/{}", s.id), &body.into()) {
                rep.notes.push(format!("{}: the change was not sent to the server ({e})", s.name));
                continue;
            }
            rep.sites_sent += 1;
            self.with(|c| {
                // What was sent is now the same on both sides; anything else keeps the state it was compared at.
                let (t, h): (String, String) = c.conn.query_row("SELECT there_json, here_json FROM server_site WHERE link_id = ?1 AND remote_id = ?2 AND site_id = ?3", [self.link, s.id, id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                let (mut t, mut h): (SiteValues, SiteValues) = (serde_json::from_str(&t)?, serde_json::from_str(&h)?);
                if send.position != there.position { t.position = send.position; h.position = send.position; }
                if send.elevation != there.elevation { t.elevation = send.elevation; h.elevation = send.elevation; }
                if send.notes != there.notes { t.notes = send.notes.clone(); h.notes = send.notes.clone(); }
                c.conn.execute("UPDATE server_site SET there_json = ?3, here_json = ?4 WHERE link_id = ?1 AND remote_id = ?2", params![self.link, s.id, serde_json::to_string(&t)?, serde_json::to_string(&h)?])?;
                Ok(())
            })?;
        }
        Ok(rep.sites_sent > 0)
    }

    /// Folders, and what changed about sites and recorders known here.
    fn frame(&self, cat: &mut Catalog, state: &State, rep: &mut Report) -> Result<Frame> {
        let tx = cat.conn.transaction()?;
        let mount = mounts(&tx.query_row("SELECT mounts_json FROM server_link WHERE id = ?1", [self.link], |r| r.get::<_, String>(0))?).remove(self.machine);
        tx.execute("UPDATE server_link SET name = ?2 WHERE id = ?1", params![self.link, state.name])?;
        let mut frame = Frame { link: self.link, run_key: new_uid(), roots: HashMap::new(), sites: state.sites.iter().map(|s| (s.id, s.clone())).collect(),
            devices: state.devices.iter().map(|d| (d.id, d.clone())).collect(), used_devices: HashSet::new(), waiting: HashSet::new() };
        for r in &state.roots {
            if !r.path.is_empty() && !is_safe(&r.path) { return Err(format!("folder of the server refused: {}", r.path).into()); }
            if !is_name(&r.uid) { return Err(format!("folder of the server refused: {}", r.name).into()); }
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
        for s in &state.sites { rep.sites_changed += usize::from(frame.refresh_site(&tx, s, &mut rep.notes)?); }
        for d in &state.devices { frame.refresh_device(&tx, d)?; }
        tx.commit()?;
        Ok(frame)
    }

    /// Recordings, one block of ids at a time and only blocks that changed. False: cancelled.
    fn recordings(&self, state: &State, frame: &mut Frame, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<bool> {
        let done = self.blocks(state, frame, rep, progress);
        // Clock periods set here for a recorder also hold for its new recordings, however far the copy came.
        let mut used: Vec<i64> = frame.used_devices.iter().copied().collect();
        used.sort_unstable();
        self.with(|c| crate::clock::reapply_device_clocks(c, &used).map(|_| ()))?;
        done
    }

    fn blocks(&self, state: &State, frame: &mut Frame, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<bool> {
        let there: Vec<(i64, String)> = read(self.remote.get(&format!("/projects/{}/recordings/blocks", state.id))?)?;
        let mut known: HashMap<i64, String> = self.with(|c| Ok(c.conn.prepare("SELECT block, stamp FROM server_block WHERE link_id = ?1")?
            .query_map([self.link], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?))?;
        let todo: Vec<(i64, String)> = there.into_iter().filter(|(b, stamp)| known.remove(b).as_ref() != Some(stamp)).collect();
        // Left in `known`: blocks without any recording now.
        let gone = known.into_keys().map(|b| (b, None));
        let count = |stamp: &str| stamp.split(':').next().and_then(|n| n.parse().ok()).unwrap_or(0usize);
        let (mut done, total, mut complete) = (0, todo.iter().map(|t| count(&t.1)).sum(), true);
        for (block, stamp) in todo.into_iter().map(|(b, s)| (b, Some(s))).chain(gone) {
            if self.stopped() { return Ok(false); }
            progress(Step { what: "recordings", done, total });
            let (first, end) = (block * BLOCK, (block + 1) * BLOCK);
            let rows: Vec<RemoteRecording> = match &stamp {
                Some(_) => read(self.remote.get(&format!("/projects/{}/recordings?meta=true&limit={BLOCK}&after={}&before={end}", state.id, first - 1))?)?,
                None => vec![],
            };
            done += stamp.as_deref().map_or(0, count);
            self.with(|c| {
                let tx = c.conn.transaction()?;
                // Files came or went since the stamp was read: it is not that of these rows, and could be the stamp again later.
                let (mut whole, mut replaced) = (stamp.as_deref().is_none_or(|s| count(s) == rows.len()), vec![]);
                for r in &rows {
                    match frame.put(&tx, r)? { Put::New => rep.new += 1, Put::Changed => rep.changed += 1, Put::Replaced(id) => { rep.changed += 1; replaced.push(id); } Put::Refused => rep.refused += 1, Put::Same => {} Put::Later => { whole = false; frame.waiting.insert(r.id); } }
                }
                let seen: HashSet<i64> = rows.iter().map(|r| r.id).collect();
                let here: Vec<(i64, i64)> = tx.prepare_cached("SELECT x.remote_id, r.asset_id FROM server_recording x JOIN recording r ON r.id = x.recording_id JOIN asset a ON a.id = r.asset_id
                                                               WHERE x.link_id = ?1 AND x.remote_id >= ?2 AND x.remote_id < ?3 AND a.status != 'missing'")?
                    .query_map([self.link, first, end], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
                for (_, asset) in here.iter().filter(|(remote, _)| !seen.contains(remote)) {
                    rep.missing += tx.execute("UPDATE asset SET status = 'missing' WHERE id = ?1", [asset])?;
                }
                match &stamp {
                    Some(s) if whole => { tx.execute("INSERT OR REPLACE INTO server_block(link_id, block, stamp) VALUES (?1, ?2, ?3)", params![self.link, block, s])?; }
                    Some(_) => complete = false,
                    None => { tx.execute("DELETE FROM server_block WHERE link_id = ?1 AND block = ?2", [self.link, block])?; }
                }
                tx.commit()?;
                for id in replaced {
                    let path = match place(c, id, self.machine)? { Place::Here(p) | Place::Server { keep: Some(p), .. } => Some(p.to_string_lossy().into_owned()), _ => None };
                    rep.replaced.push(Replaced { id, path });
                }
                Ok(())
            })?;
        }
        if complete { self.with(|c| { c.conn.execute("UPDATE server_link SET recordings_stamp = ?2 WHERE id = ?1", params![self.link, state.recordings])?; Ok(()) })?; }
        Ok(true)
    }

    /// Results of one run that changed. False: cancelled.
    /// `waiting`: recordings (ids there) that are not taken over yet; the results can be of audio that is not here.
    fn results(&self, run: &RemoteRun, waiting: &HashSet<i64>, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<bool> {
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
                if waiting.contains(&remote) { continue; }   // `put` asks for them once it is taken over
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
            // Left in `there`: recordings that came after the list was read. `put` asks for their results again.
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
                    // computed here while the server was asked: what was computed here is never replaced
                    if tx.prepare_cached("SELECT server_done_at IS NULL FROM run_coverage WHERE run_id = ?1 AND recording_id = ?2")?.query_row([run_id, here], |x| x.get(0)).optional()? == Some(true) { continue; }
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
enum Put { New, Changed, Same, Refused,
    /// The recording with this id, and there is other audio at its path now.
    Replaced(i64),
    /// The next time: its folder, site or recorder came after the state was read, or its old file is in use.
    Later }

/// The surroundings of recordings, server ids to local ones.
struct Frame {
    link: i64,
    /// Same for all import batches of this copy.
    run_key: String,
    roots: HashMap<i64, Root>,
    sites: HashMap<i64, RemoteSite>,
    devices: HashMap<i64, RemoteDevice>,
    used_devices: HashSet<i64>,
    /// Ids there of recordings for the next time.
    waiting: HashSet<i64>,
}

impl Frame {
    /// Local id and last seen state of a site or recorder.
    fn known(&self, conn: &Connection, table: &str, remote: i64) -> Result<Option<(i64, String)>> {
        Ok(conn.prepare_cached(&format!("SELECT {table}_id, stamp FROM server_{table} WHERE link_id = ?1 AND remote_id = ?2"))?
            .query_row([self.link, remote], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
    }

    /// Take over what changed there; it also wins over a change made here at the same time. True: something is different here now.
    fn refresh_site(&self, conn: &Connection, s: &RemoteSite, notes: &mut Vec<String>) -> Result<bool> {
        let stamp = stamp_of(s);
        let Some((id, old)) = self.known(conn, "site", s.id)? else { return Ok(false) };
        let seen: (Option<String>, Option<String>) = conn.query_row("SELECT there_json, here_json FROM server_site WHERE link_id = ?1 AND remote_id = ?2", [self.link, s.id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if old == stamp && seen.0.is_some() { return Ok(false); }
        let there = SiteValues::there(s);
        let here = SiteValues::here(conn, id)?;
        if old == stamp { return self.mark_site(conn, s, &here).map(|_| false); }
        // Compared for the first time: nothing counts as changed here.
        let seen = match seen { (Some(t), Some(h)) => (serde_json::from_str(&t)?, serde_json::from_str(&h)?), _ => (SiteValues::default(), here.clone()) };
        let (position, p) = settle(&there.position, &here.position, (&seen.0.position, &seen.1.position));
        let (elevation, e) = settle(&there.elevation, &here.elevation, (&seen.0.elevation, &seen.1.elevation));
        let (text, n) = settle(&there.notes, &here.notes, (&seen.0.notes, &seen.1.notes));
        let mut lost = Vec::new();
        if p { lost.push(format!("coordinates {}", here.position.map_or("none".into(), |(a, b)| format!("{a}, {b}")))); }
        if e { lost.push(format!("elevation {}", here.elevation.map_or("none".into(), |e| e.to_string()))); }
        if n { lost.push(format!("notes “{}”", here.notes.as_deref().unwrap_or(""))); }
        if !lost.is_empty() { notes.push(format!("{}: also changed on the server, whose values hold. Replaced here: {}", s.name, lost.join(", "))); }
        let now = SiteValues { position, elevation, notes: text.clone() };
        conn.execute("UPDATE site SET lat = ?2, lon = ?3, elevation = ?4, notes = ?5 WHERE id = ?1", params![id, position.map(|p| p.0), position.map(|p| p.1), elevation, text])?;
        // A field that changed only here since keeps its old mark and is sent the next time.
        let mark = SiteValues {
            position: if there.position == seen.0.position { seen.1.position } else { position },
            elevation: if there.elevation == seen.0.elevation { seen.1.elevation } else { elevation },
            notes: if there.notes == seen.0.notes { seen.1.notes } else { text },
        };
        self.mark_site(conn, s, &mark)?;
        Ok(now != here)
    }
    /// Remember both sides' values as compared.
    fn mark_site(&self, conn: &Connection, s: &RemoteSite, here: &SiteValues) -> Result<()> {
        conn.execute("UPDATE server_site SET stamp = ?3, there_json = ?4, here_json = ?5 WHERE link_id = ?1 AND remote_id = ?2",
            params![self.link, s.id, stamp_of(s), serde_json::to_string(&SiteValues::there(s))?, serde_json::to_string(here)?])?;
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
            self.mark_site(conn, s, &SiteValues::here(conn, id)?)?;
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
        if !self.roots.contains_key(&r.root) || r.site.is_some_and(|s| !self.sites.contains_key(&s)) || r.device.is_some_and(|d| !self.devices.contains_key(&d)) { return Ok(Put::Later); }
        let (site, device) = (self.site(conn, r.site)?, self.device(conn, r.device)?);
        self.used_devices.extend(device);
        let Some(root) = self.roots.get_mut(&r.root) else { return Ok(Put::Later) };
        let here = match &linked { Some((id, _)) => Some(*id), None => conn.query_row("SELECT id FROM recording WHERE uid = ?1", [&r.uid], |x| x.get(0)).optional()? };
        let now = Version { path: r.path.clone(), size: Some(r.size), mtime: Some(r.mtime), hash: r.quick_hash.clone() };
        let was: Option<(i64, Version)> = match here {
            Some(id) => Some(conn.query_row("SELECT a.id, a.rel_path, a.size, a.mtime, a.quick_hash FROM asset a JOIN recording r ON r.asset_id = a.id WHERE r.id = ?1", [id],
                |x| Ok((x.get(0)?, Version { path: x.get(1)?, size: x.get(2)?, mtime: x.get(3)?, hash: x.get(4)? })))?),
            None => None,
        };
        let same = was.as_ref().is_some_and(|w| w.1.same_content(&now));
        let moved = was.as_ref().is_none_or(|w| w.1.path != now.path);
        // Fetched files are found by their path: none may stay that has the old content, or is of the recording that had the path.
        if let (Some(dir), true) = (&root.cache, !same || moved) {
            for p in std::iter::once(&now.path).chain(was.as_ref().map(|w| &w.1.path)) {
                let f = dir.join(p);
                if f.is_file() && std::fs::remove_file(&f).is_err() { return Ok(Put::Later); }
            }
        }
        // Results that are on the server already are copied for it, although nothing about them has changed there.
        if linked.is_none() || !same { conn.prepare_cached("UPDATE server_run SET stamp = NULL WHERE link_id = ?1 AND stamp IS NOT NULL")?.execute([self.link])?; }
        // Another file held this path, or one whose recording was removed here: it gets its own path when its turn comes.
        conn.prepare_cached("UPDATE asset SET rel_path = rel_path || ' (before, ' || id || ')', status = 'missing' WHERE root_id = ?1 AND rel_path = ?2
                             AND id IS NOT (SELECT asset_id FROM recording WHERE uid = ?3)")?.execute(params![root.id, r.path, r.uid])?;
        let (id, done) = match here.zip(was) {
            Some((id, (asset, _))) => {
                if !same { forget_audio(conn, id)?; }
                conn.execute("UPDATE asset SET rel_path = ?2, size = ?3, mtime = ?4, quick_hash = ?5, full_hash = CASE WHEN ?6 THEN full_hash END, status = 'ok' WHERE id = ?1",
                    params![asset, r.path, r.size, r.mtime, r.quick_hash, same])?;
                (id, if same && !moved { Put::Changed } else { Put::Replaced(id) })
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
                (id, Put::New)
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
        Ok(done)
    }
}

/// The file has other content now: what was computed from the old one is wrong, also what was computed here.
fn forget_audio(conn: &Connection, recording: i64) -> Result<()> {
    conn.execute("UPDATE label SET detection_id = NULL WHERE detection_id IN (SELECT id FROM detection WHERE recording_id = ?1)", [recording])?;
    // those of detections go with them
    conn.execute("DELETE FROM call_measure WHERE item IN (SELECT 'l:' || uid FROM label WHERE recording_id = ?1)", [recording])?;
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
    struct Fake { patched: RefCell<Vec<Value>>, site: RefCell<Value>, recs: RefCell<Vec<Value>>, results: RefCell<Vec<(i64, i64, Value)>>, asked: RefCell<Vec<String>>, root: RefCell<Option<String>> }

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
                json!({"id": 3, "uid": "p", "name": "Owls", "roots": [{"id": 1, "uid": self.root.borrow().as_deref().unwrap_or("o"), "name": "NAS", "path": "rec"}], "sites": [*self.site.borrow()], "devices": [],
                    "recordings": format!("{}:{}", self.recs.borrow().len(), stamp_of(&*self.recs.borrow())), "openJobs": 0,
                    "runs": [{"id": 5, "uid": "run-1", "kind": "inference", "model": "BirdNET", "modelVersion": null, "paramsJson": "{\"geo\":0.03}", "createdAt": 9, "stamp": stamp_of(&*self.results.borrow())}]})
            } else if path.ends_with("/blocks") {
                let mut blocks: BTreeMap<i64, Vec<Value>> = BTreeMap::new();
                for r in self.recs.borrow().iter() { blocks.entry(r["id"].as_i64().unwrap() / BLOCK).or_default().push(r.clone()); }
                json!(blocks.iter().map(|(b, r)| (b, format!("{}:{}", r.len(), stamp_of(r)))).collect::<Vec<_>>())
            } else if path.contains("/recordings?") {
                let num = |key: &str| path.split(key).nth(1).unwrap().split('&').next().unwrap().parse::<i64>().unwrap();
                let (after, before) = (num("after="), num("before="));
                json!(self.recs.borrow().iter().filter(|r| (after + 1..before).contains(&r["id"].as_i64().unwrap())).collect::<Vec<_>>())
            } else if path.contains("/coverage") {
                json!(self.results.borrow().iter().map(|r| (r.0, r.1)).collect::<Vec<_>>())
            } else { panic!("{path}") };
            Ok(serde_json::to_vec(&v)?)
        }
        fn post(&self, _: &str, body: &Value) -> Result<Vec<u8>> {
            let ids: Vec<i64> = serde_json::from_value(body["recordings"].clone())?;
            Ok(serde_json::to_vec(&self.results.borrow().iter().filter(|r| ids.contains(&r.0)).map(|r| json!({"recording": r.0, "doneAt": r.1,
                "lat": self.site.borrow()["lat"], "lon": self.site.borrow()["lon"], "startMs": 1000 * r.0, "localOffsetMin": 60, "detections": r.2})).collect::<Vec<_>>())?)
        }
        fn patch(&self, path: &str, body: &Value) -> Result<Vec<u8>> {
            assert_eq!(path, "/sites/7");
            self.patched.borrow_mut().push(body.clone());
            let mut site = self.site.borrow_mut();
            for (k, v) in body["was"].as_object().unwrap() { if site[k] != *v { return Err("409".into()); } }
            for (k, v) in body.as_object().unwrap().iter().filter(|x| x.0 != "was") { site[k] = v.clone(); }
            Ok(serde_json::to_vec(&*site)?)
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
        fn get_id(&self, uid: &str) -> i64 { self.get(&format!("SELECT id FROM recording WHERE uid = '{uid}'")) }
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
        // and only the part of the list where something did
        c.fake.rec(5001, "far.wav");
        assert_eq!(c.sync().new, 1);
        assert_eq!(c.fake.asked.borrow()[1..], ["/projects/3/recordings/blocks", "/projects/3/recordings?meta=true&limit=1000&after=4999&before=6000", "/runs/5/coverage?limit=50000&after=0"],
            "and once whether it has results already");
        c.fake.recs.borrow_mut().pop();
        assert_eq!(c.sync().missing, 1);
        assert_eq!(c.fake.asked.borrow()[1..], ["/projects/3/recordings/blocks"], "a part without any recording is not asked for");
        assert!(c.sync().is_empty());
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
        assert_eq!((s.kind.as_str(), s.recordings, s.last_import_recordings), ("server", 3, 1));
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
        let r1: i64 = c.get("SELECT id FROM recording WHERE uid = 'r1'");
        let run: i64 = c.get("SELECT id FROM run");
        assert_eq!(runs::uncovered(&c.cat.lock().unwrap(), run, &[r1, r2]).unwrap(), [r1, r2], "computed there for another position than the one here");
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
    fn changes_of_a_site_go_both_ways() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        let sent = || std::mem::take(&mut *c.fake.patched.borrow_mut());
        let here = || c.get::<String>("SELECT COALESCE(lat || ' ' || lon, '-') || ' ' || COALESCE(elevation, '-') || ' ' || COALESCE(notes, '-') FROM site");
        assert!(c.sync().is_empty() && sent().is_empty());
        c.sql("UPDATE site SET lat = 51.5, notes = 'at the pond', name = 'Pond'");
        let r = c.sync();
        assert_eq!((r.sites_sent, r.notes.len()), (1, 0));
        assert_eq!(sent(), [json!({"lat": 51.5, "lon": 8.0, "notes": "at the pond", "was": {"lat": 51.0, "lon": 8.0, "notes": null}})], "a name is no change: it comes from the folder");
        assert!(c.sync().is_empty() && sent().is_empty(), "sent once");
        // different fields on both sides: both hold
        c.sql("UPDATE site SET elevation = 80");
        c.fake.site.borrow_mut()["notes"] = json!("moved 3 May");
        let r = c.sync();
        assert_eq!((r.sites_sent, r.sites_changed, sent().len(), here().as_str()), (1, 1, 1, "51.5 8.0 80.0 moved 3 May"));
        // the same field: the server's holds, and it is said what was here
        c.sql("UPDATE site SET lat = 1.0, lon = 2.0");
        c.fake.site.borrow_mut()["lat"] = json!(52.0);
        let r = c.sync();
        assert_eq!((r.sites_sent, r.notes), (0, vec!["Moor: also changed on the server, whose values hold. Replaced here: coordinates 1, 2".to_string()]));
        assert_eq!(here(), "52.0 8.0 80.0 moved 3 May");
        // cleared there, cleared here
        c.fake.site.borrow_mut()["notes"] = Value::Null;
        c.sync();
        c.sql("UPDATE site SET lat = NULL, lon = NULL");
        c.sync();
        assert_eq!((here().as_str(), &sent()[..]), ("- 80.0 -", &[json!({"lat": null, "lon": null, "was": {"lat": 52.0, "lon": 8.0}})][..]));
        assert!(c.sync().is_empty());
        // changed there between reading and sending: nothing is overwritten
        c.sql("UPDATE site SET elevation = 90");
        let state: State = read(c.fake.get("/state").unwrap()).unwrap();
        c.fake.site.borrow_mut()["elevation"] = json!(70.0);
        let mut rep = Report::default();
        assert!(!Sync { cat: &c.cat, link: c.link, remote: &c.fake, project_dir: &c.dir, machine: "m", cancel: &AtomicBool::new(false) }.send_sites(&state, &mut rep).unwrap());
        assert_eq!((rep.notes.len(), here().as_str()), (1, "- 90.0 -"));
        assert_eq!((c.sync().notes.len(), here().as_str()), (1, "- 70.0 -"));
    }

    /// A scan on the server may add a site between the answers for the state and the recordings.
    #[test]
    fn a_recording_whose_site_is_not_known_yet_waits() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.fake.rec(3, "c.wav");
        c.fake.recs.borrow_mut()[2]["site"] = json!(8);
        c.fake.result(3, 100, 0.7);
        let r = c.sync();
        assert_eq!((r.new, r.results), (2, 2));
        c.fake.site.borrow_mut()["id"] = json!(8);
        assert_eq!(c.sync().results, 1, "its results, which were there the first time already");
        assert_eq!(c.get::<String>("SELECT s.name FROM recording r JOIN site s ON s.id = r.site_id WHERE r.uid = 'r3'"), "Moor");
    }

    /// Files renamed one after the other on the server, or listed again after their recording was removed here.
    #[test]
    fn a_path_can_go_to_another_recording() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        { let mut r = c.fake.recs.borrow_mut(); r[0]["path"] = json!("b.wav"); r[1]["path"] = json!("a.wav"); }
        assert_eq!(c.sync().changed, 2);
        let paths = || c.get::<String>("SELECT group_concat(uid || ' ' || rel_path || ' ' || status) FROM (SELECT r.uid, a.rel_path, a.status FROM recording r JOIN asset a ON a.id = r.asset_id ORDER BY r.uid)");
        assert_eq!(paths(), "r1 b.wav ok,r2 a.wav ok");
        c.sql("DELETE FROM recording WHERE uid = 'r1'");
        connect(&c.cat.lock().unwrap(), "http://server", &read(c.fake.get("/state").unwrap()).unwrap(), None, "m").unwrap();
        assert_eq!((c.sync().new, paths().as_str()), (1, "r1 b.wav ok,r2 a.wav ok"));
    }

    /// Something happens here while the server is asked for results; `fail`: and it does not answer.
    struct During<'a> { c: &'a Copy, sql: &'a str, fail: bool }
    impl Remote for During<'_> {
        fn get(&self, path: &str) -> Result<Vec<u8>> { self.c.fake.get(path) }
        fn post(&self, path: &str, body: &Value) -> Result<Vec<u8>> {
            self.c.sql(self.sql);
            if self.fail { Err("away".into()) } else { self.c.fake.post(path, body) }
        }
        fn patch(&self, path: &str, body: &Value) -> Result<Vec<u8>> { self.c.fake.patch(path, body) }
    }
    impl During<'_> {
        fn sync(&self) -> (Report, Result<()>) {
            let mut rep = Report::default();
            let r = Sync { cat: &self.c.cat, link: self.c.link, remote: self, project_dir: &self.c.dir, machine: "m", cancel: &AtomicBool::new(false) }.run_into(&mut rep, &mut |_| {});
            (rep, r)
        }
    }

    #[test]
    fn what_was_done_before_an_error_is_known() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        c.fake.recs.borrow_mut()[0]["quickHash"] = json!("other");
        c.fake.result(1, 200, 0.7);
        let (rep, r) = During { c: &c, sql: "", fail: true }.sync();
        assert!(r.is_err());
        assert_eq!((rep.changed, rep.replaced.len()), (1, 1));
        let r = c.sync();
        assert_eq!((r.replaced.len(), r.results), (0, 1));
    }

    #[test]
    fn a_result_computed_here_while_the_server_is_asked_stays() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        let sql = "INSERT INTO run_coverage(run_id, recording_id, done_at) SELECT u.id, r.id, 5 FROM run u, recording r WHERE r.uid = 'r1';
                   INSERT INTO detection(run_id, recording_id, t0, t1, class, score) SELECT u.id, r.id, 0, 3, 'mine', 1 FROM run u, recording r WHERE r.uid = 'r1';";
        let (rep, r) = During { c: &c, sql, fail: false }.sync();
        r.unwrap();
        assert_eq!(rep.results, 1);
        assert_eq!(c.get::<String>("SELECT group_concat(r.uid || ' ' || d.class, ', ') FROM detection d JOIN recording r ON r.id = d.recording_id ORDER BY r.uid"), "r1 mine, r2 Strix aluco");
        assert!(c.sync().is_empty());
    }

    /// Recordings are found by their path in the folder with the fetched files.
    #[test]
    fn a_fetched_file_is_never_taken_for_another_recording() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        let file = |uid: &str| { let id = c.get_id(uid); match place(&c.cat.lock().unwrap(), id, "m").unwrap() { Place::Server { keep: Some(p), .. } | Place::Here(p) => p, p => panic!("{p:?}") } };
        let (a, b) = (file("r1"), file("r2"));
        std::fs::create_dir_all(a.parent().unwrap()).unwrap();
        for f in [&a, &b] { std::fs::write(f, b"0123456789").unwrap(); }
        { let mut r = c.fake.recs.borrow_mut(); r[0]["path"] = json!("b.wav"); r[1]["path"] = json!("a.wav"); }
        assert_eq!(c.sync().replaced.len(), 2);
        assert!(!a.exists() && !b.exists());
        // a new recording under a path that had a file
        std::fs::write(a.with_file_name("c.wav"), b"old").unwrap();
        c.fake.rec(3, "c.wav");
        assert_eq!(c.sync().new, 1);
        assert!(!a.with_file_name("c.wav").exists());
    }

    /// As on Windows, where a file that is being read cannot be deleted.
    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_deleted_is_tried_again() {
        use std::os::unix::fs::PermissionsExt;
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        let id = c.get_id("r1");
        let Place::Server { keep: Some(f), .. } = place(&c.cat.lock().unwrap(), id, "m").unwrap() else { panic!() };
        let dir = f.parent().unwrap();
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(&f, b"0123456789").unwrap();
        let mode = |m| std::fs::set_permissions(dir, std::fs::Permissions::from_mode(m)).unwrap();
        mode(0o555);
        if std::fs::write(dir.join("x"), b"").is_ok() { mode(0o755); return; }   // root may do everything
        c.fake.recs.borrow_mut()[0]["quickHash"] = json!("other");
        c.fake.result(1, 200, 0.9);
        let (first, hash) = (c.sync(), c.get::<String>("SELECT quick_hash FROM asset WHERE rel_path = 'a.wav'"));
        mode(0o755);
        assert_eq!((first.changed, hash.as_str()), (0, "h1"), "the old file is still what the catalog says");
        let score = || c.get::<f64>(&format!("SELECT score FROM detection WHERE recording_id = {id}"));
        assert_eq!((first.results, score()), (0, 0.5), "no finds of the new file with the old one");
        let r = c.sync();
        assert_eq!((r.changed, r.results, f.exists(), score()), (1, 1, false, 0.9));
    }

    /// A file that was away only while its block was read: the stamp is soon the one from before again.
    #[test]
    fn a_stamp_does_not_stand_for_other_rows() {
        struct Away<'a>(&'a Fake);
        impl Remote for Away<'_> {
            fn get(&self, path: &str) -> Result<Vec<u8>> {
                let body = self.0.get(path)?;
                if !path.contains("/recordings?") { return Ok(body); }
                let rows: Vec<Value> = serde_json::from_slice(&body)?;
                Ok(serde_json::to_vec(&rows.into_iter().filter(|r| r["id"] != 2).collect::<Vec<_>>())?)
            }
            fn post(&self, path: &str, body: &Value) -> Result<Vec<u8>> { self.0.post(path, body) }
            fn patch(&self, path: &str, body: &Value) -> Result<Vec<u8>> { self.0.patch(path, body) }
        }
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        c.fake.recs.borrow_mut()[0]["mtime"] = json!(2);
        let r = Sync { cat: &c.cat, link: c.link, remote: &Away(&c.fake), project_dir: &c.dir, machine: "m", cancel: &AtomicBool::new(false) }.run(&mut |_| {}).unwrap();
        assert_eq!(r.missing, 1);
        assert_eq!(c.sync().changed, 1, "it is back");
        assert!(c.sync().is_empty());
        assert_eq!(c.fake.asked.borrow().len(), 1, "and that holds");
    }

    #[test]
    fn a_file_is_outdated_when_its_content_or_path_is() {
        let c = Copy::new(Catalog::open_in_memory().unwrap());
        c.sync();
        let id = c.get_id("r1");
        let then = version(&c.cat.lock().unwrap(), id).unwrap();
        let after = |sql: &str| { c.sql(sql); outdated(&c.cat.lock().unwrap(), id, &then).unwrap() };
        assert!(!after("UPDATE asset SET mtime = 99"));
        assert!(after("UPDATE asset SET quick_hash = 'x' WHERE rel_path = 'a.wav'"));
        assert!(after("UPDATE asset SET quick_hash = 'h1', rel_path = 'z.wav' WHERE rel_path = 'a.wav'"));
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
               INSERT INTO run_coverage(run_id, recording_id) SELECT u.id, r.id FROM run u, recording r WHERE u.uid = 'own';
               INSERT INTO label_set(uid, name, kind, created_at, updated_at) VALUES ('own', 'Mine', 'annotation', 0, 0);
               INSERT INTO label(uid, label_set_id, recording_id, t0, t1, class, created_at, updated_at) SELECT 'l' || r.uid, 1, r.id, 0, 3, 'x', 0, 0 FROM recording r;
               INSERT INTO call_measure(item, box, v) SELECT 'd:' || id, '', 1 FROM detection UNION ALL SELECT 'l:' || uid, '', 1 FROM label;");
        // touched only: the same file
        c.fake.recs.borrow_mut()[0]["mtime"] = json!(2);
        let r = c.sync();
        assert_eq!((r.changed, r.replaced), (1, vec![]));
        assert!(kept.exists());
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM call_measure"), 4);
        c.fake.recs.borrow_mut()[0]["quickHash"] = json!("other");
        assert_eq!(c.sync().replaced, [Replaced { id: r1, path: Some(kept.to_string_lossy().into_owned()) }], "pictures and audio that are shown have to go");
        assert!(!kept.exists(), "the fetched file is outdated");
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM run_coverage v JOIN run u ON u.id = v.run_id WHERE u.uid = 'own'"), 1);
        assert_eq!(c.get::<String>("SELECT group_concat(item, ' ') FROM call_measure WHERE item LIKE 'l:%'"), "l:lr2", "nor do measurements of the old audio stay");
        assert_eq!(c.get::<i64>("SELECT COUNT(*) FROM call_measure WHERE item LIKE 'd:%'"), 1);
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
        // the folder that fetched files go into, and that is deleted with them
        for bad in ["../../..", "/etc", "", "a/b", "C:"] {
            let c = Copy::new(Catalog::open_in_memory().unwrap());
            *c.fake.root.borrow_mut() = Some(bad.into());
            let s = Sync { cat: &c.cat, link: c.link, remote: &c.fake, project_dir: &c.dir, machine: "m", cancel: &AtomicBool::new(false) };
            assert!(s.run(&mut |_| {}).is_err(), "{bad}");
            assert!(cache_dirs(&c.cat.lock().unwrap(), c.link, &c.dir).unwrap().is_empty(), "{bad}");
        }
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
