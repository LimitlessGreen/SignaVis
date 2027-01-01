//! Runs (inference over recordings) and the job queue (data management phases 4/5).
//!
//! A run is one model with one parameter set: the same model and parameters started again (on
//! another view, after a restart) continue the same run and only compute recordings it has not
//! covered yet. Detections store the class as given by the model (BirdNET: scientific name).
//!
//! Jobs are the queue entries the Lite runner works through; one row per "Run X on view".
//! Status: queued → running → done | failed | cancelled; a crash leaves `running`, which
//! `requeue_interrupted` turns back into `queued` at the next start.

use crate::{Catalog, Result, new_uid, now_ms};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// FNV-1a 64: stable across Rust versions (DefaultHasher is not).
fn fnv64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() { h ^= b as u64; h = h.wrapping_mul(0x100000001b3); }
    h
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunSpec {
    /// inference / classifier / imported
    pub kind: String,
    pub model: String,
    pub model_version: Option<String>,
    /// Canonical JSON of the parameters that change results (thresholds, overlap, geo …).
    pub params_json: String,
}

impl RunSpec {
    pub fn key(&self) -> String {
        format!("run-{:016x}", fnv64(&format!("{}\n{}\n{}\n{}", self.kind, self.model,
            self.model_version.as_deref().unwrap_or(""), self.params_json)))
    }
}

/// Settings of a BirdNET run, the same in Lite and on the server.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BirdnetParams {
    pub min_confidence: f32,
    pub overlap: f64,
    /// Use the geo model with each recording's position and week (no position: not filtered).
    pub use_geo: bool,
    pub geo_threshold: f32,
}
impl Default for BirdnetParams {
    fn default() -> Self { Self { min_confidence: 0.25, overlap: 0.0, use_geo: true, geo_threshold: 0.03 } }
}

impl BirdnetParams {
    /// The run of these settings with model `model_id` (`has_geo`: it comes with a geo model).
    pub fn spec(&self, model_id: &str, has_geo: bool) -> RunSpec {
        // Rounded: f32 → JSON would write 0.029999999, and the key must not depend on float noise. Written out,
        // because the order of keys in serde_json changes with a cargo feature any dependency can switch on.
        let r4 = |x: f64| serde_json::json!((x * 1e4).round() / 1e4).to_string();
        let geo = if self.use_geo && has_geo { r4(self.geo_threshold as f64) } else { "null".into() };
        let params_json = format!(r#"{{"geo":{geo},"minConfidence":{},"overlap":{}}}"#, r4(self.min_confidence as f64), r4(self.overlap));
        RunSpec { kind: "inference".into(), model: model_id.into(), model_version: None, params_json }
    }
}

/// The run for `spec`, created when new.
pub fn ensure_run(cat: &Catalog, spec: &RunSpec) -> Result<i64> {
    let key = spec.key();
    if let Some(id) = cat.conn.query_row("SELECT id FROM run WHERE uid = ?1", [&key], |r| r.get(0)).optional()? {
        return Ok(id);
    }
    cat.conn.execute(
        "INSERT INTO run(uid, kind, model, model_version, params_json, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6)",
        params![key, spec.kind, spec.model, spec.model_version, spec.params_json, now_ms()])?;
    Ok(cat.conn.last_insert_rowid())
}

/// Whether results of a run with these parameters depend on where and when the recording was made.
fn uses_geo(kind: &str, params_json: Option<&str>) -> bool {
    kind == "inference" && params_json.and_then(|p| serde_json::from_str::<serde_json::Value>(p).ok()).is_some_and(|p| p.get("geo").is_some_and(|g| !g.is_null()))
}

/// Of `ids`, those the run has not processed yet (order kept). With the location filter also those
/// that have moved since: their results left out other species than they would now.
pub fn uncovered(cat: &Catalog, run_id: i64, ids: &[i64]) -> Result<Vec<i64>> {
    let geo = cat.conn.query_row("SELECT kind, params_json FROM run WHERE id = ?1", [run_id], |r| Ok(uses_geo(&r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?.as_deref()))).optional()?.unwrap_or(false);
    let mut st = cat.conn.prepare_cached("SELECT place FROM run_coverage WHERE run_id = ?1 AND recording_id = ?2")?;
    let mut out = Vec::new();
    for &id in ids {
        let done = match st.query_row(params![run_id, id], |r| r.get::<_, Option<String>>(0)).optional()? {
            None => false,
            Some(Some(then)) if geo => target(cat, id)?.is_none_or(|t| t.place() == then),
            Some(_) => true,
        };
        if !done { out.push(id); }
    }
    Ok(out)
}

/// Coverage of the runs with the location filter: run, recording, the place it was computed for, the place now.
fn geo_coverage(conn: &rusqlite::Connection, mut each: impl FnMut(i64, i64, Option<String>, String) -> Result<()>) -> Result<()> {
    let runs: Vec<(i64, String, Option<String>)> = conn.prepare("SELECT id, kind, params_json FROM run")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<std::result::Result<_, _>>()?;
    let mut st = conn.prepare(
        "SELECT r.id, r.start_ms, r.local_offset_min, COALESCE(r.lat, s.lat), COALESCE(r.lon, s.lon), c.place
         FROM run_coverage c JOIN recording r ON r.id = c.recording_id LEFT JOIN site s ON s.id = r.site_id WHERE c.run_id = ?1")?;
    for (run, ..) in runs.iter().filter(|(_, kind, p)| uses_geo(kind, p.as_deref())) {
        let mut rows = st.query([run])?;
        while let Some(r) = rows.next()? {
            let t = RecTarget { id: r.get(0)?, start_ms: r.get(1)?, local_offset_min: r.get(2)?, lat: r.get(3)?, lon: r.get(4)? };
            each(*run, t.id, r.get(5)?, t.place())?;
        }
    }
    Ok(())
}

/// How many recordings have results from a location filter that was set to another place or week than
/// they have now. The results stay until BirdNET runs again.
pub fn moved_since(cat: &Catalog) -> Result<usize> {
    let mut moved = std::collections::HashSet::new();
    geo_coverage(&cat.conn, |_, rec, then, now| { if then.is_some_and(|t| t != now) { moved.insert(rec); } Ok(()) })?;
    Ok(moved.len())
}

/// Coverage from before places were noted: take today's, so that later changes show.
pub(crate) fn backfill_places(conn: &rusqlite::Connection) -> Result<()> {
    let mut rows = Vec::new();
    geo_coverage(conn, |run, rec, _, now| { rows.push((run, rec, now)); Ok(()) })?;
    let tx = conn.unchecked_transaction()?;
    {
        let mut st = tx.prepare("UPDATE run_coverage SET place = ?3 WHERE run_id = ?1 AND recording_id = ?2")?;
        for r in rows { st.execute(r)?; }
    }
    tx.commit()?;
    Ok(())
}

/// What a run needs to know about a recording: its start (for the geo week) and position
/// (own, else its site's).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecTarget {
    pub id: i64,
    pub start_ms: Option<i64>,
    pub local_offset_min: Option<i64>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
}

impl RecTarget {
    /// What the location filter sees of the recording: position to about 100 m and BirdNET's week of the
    /// year (four per month; 0: no date). Empty without a position: nothing is filtered then.
    pub fn place(&self) -> String {
        use chrono::Datelike;
        let (Some(lat), Some(lon)) = (self.lat, self.lon) else { return String::new() };
        let week = self.start_ms.and_then(|s| chrono::DateTime::from_timestamp_millis(s + self.local_offset_min.unwrap_or(0) * 60_000))
            .map_or(0, |d| d.month0() * 4 + (d.day0() / 7).min(3) + 1);
        format!("{} {} {week}", (lat * 1000.0).round() as i64, (lon * 1000.0).round() as i64)
    }
}

pub fn target(cat: &Catalog, id: i64) -> Result<Option<RecTarget>> {
    Ok(cat.conn.query_row(
        "SELECT r.id, r.start_ms, r.local_offset_min, COALESCE(r.lat, s.lat), COALESCE(r.lon, s.lon)
         FROM recording r LEFT JOIN site s ON s.id = r.site_id WHERE r.id = ?1", [id],
        |r| Ok(RecTarget { id: r.get(0)?, start_ms: r.get(1)?, local_offset_min: r.get(2)?, lat: r.get(3)?, lon: r.get(4)? }),
    ).optional()?)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Det { pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>, pub class: String, pub score: f64 }

/// Highest detection id so far. Results are replaced by inserting the new ones first and then dropping
/// the old ones up to this id: SQLite would hand deleted ids out again, and labels in the editor
/// may still name them.
pub(crate) fn last_detection_id(conn: &rusqlite::Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT COALESCE(MAX(id), 0) FROM detection", [], |r| r.get(0))?)
}

/// Labels that accepted these detections lose the link, also in the label as the app keeps it: the id
/// may be given to another detection one day, which the label would then belong to.
fn detach(conn: &rusqlite::Connection, ids: &str, p: &[&dyn rusqlite::ToSql]) -> Result<()> {
    conn.execute(&format!("UPDATE label SET extra_json = CASE WHEN json_valid(extra_json) THEN CASE WHEN json_type(extra_json, '$.adoptedFrom.id') IS NOT NULL
                             THEN json_set(extra_json, '$.adoptedFrom.id', NULL) ELSE extra_json END ELSE extra_json END,
                           detection_id = NULL WHERE detection_id IN ({ids})"), p)?;
    Ok(())
}

/// Drop a run's detections of one recording up to `last`; labels that accepted them lose the link.
pub(crate) fn drop_detections(conn: &rusqlite::Connection, run_id: i64, recording_id: i64, last: i64) -> Result<()> {
    detach(conn, "SELECT id FROM detection WHERE run_id = ?1 AND recording_id = ?2 AND id <= ?3", params![run_id, recording_id, last])?;
    conn.execute("DELETE FROM detection WHERE run_id = ?1 AND recording_id = ?2 AND id <= ?3", params![run_id, recording_id, last])?;
    Ok(())
}

pub(crate) fn mark_covered(conn: &rusqlite::Connection, run_id: i64, recording_id: i64) -> Result<()> {
    conn.execute("INSERT INTO run_coverage(run_id, recording_id, done_at) VALUES (?1, ?2, ?3)
                  ON CONFLICT(run_id, recording_id) DO UPDATE SET done_at = excluded.done_at, server_done_at = NULL, place = NULL", params![run_id, recording_id, now_ms()])?;
    Ok(())
}

/// Replace the run's detections for one recording and mark it covered (one transaction:
/// an interrupted job never leaves half a recording).
pub fn store_results(cat: &mut Catalog, run_id: i64, recording_id: i64, dets: &[Det]) -> Result<()> { store_results_at(cat, run_id, recording_id, dets, None) }

/// The same for a run with the location filter. `place`: [`RecTarget::place`] it was set to; read before
/// computing, the recording may have moved in the meantime.
pub fn store_results_at(cat: &mut Catalog, run_id: i64, recording_id: i64, dets: &[Det], place: Option<&str>) -> Result<()> {
    let tx = cat.conn.transaction()?;
    put_results(&tx, run_id, recording_id, dets, place, None)?;
    tx.commit()?;
    Ok(())
}

/// The same within a transaction. `server_done_at`: copied from a server, which finished it then.
pub(crate) fn put_results(tx: &rusqlite::Connection, run_id: i64, recording_id: i64, dets: &[Det], place: Option<&str>, server_done_at: Option<i64>) -> Result<()> {
    let last = last_detection_id(tx)?;
    {
        let mut ins = tx.prepare_cached(
            "INSERT INTO detection(run_id, recording_id, t0, t1, f0, f1, class, score) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")?;
        for d in dets { ins.execute(params![run_id, recording_id, d.t0, d.t1, d.f0, d.f1, d.class, d.score])?; }
    }
    drop_detections(tx, run_id, recording_id, last)?;
    mark_covered(tx, run_id, recording_id)?;
    if place.is_some() { tx.prepare_cached("UPDATE run_coverage SET place = ?3 WHERE run_id = ?1 AND recording_id = ?2")?.execute(params![run_id, recording_id, place])?; }
    if server_done_at.is_some() {
        tx.prepare_cached("UPDATE run_coverage SET done_at = ?3, server_done_at = ?3 WHERE run_id = ?1 AND recording_id = ?2")?.execute(params![run_id, recording_id, server_done_at])?;
    }
    Ok(())
}

/// Remove a run with its detections, their review states and measurements. Labels that accepted
/// one of them stay. Returns the number of detections removed.
pub fn delete_run(cat: &mut Catalog, run_id: i64) -> Result<usize> {
    let tx = cat.conn.transaction()?;
    detach(&tx, "SELECT id FROM detection WHERE run_id = ?1", params![run_id])?;
    tx.execute("UPDATE label SET run_id = NULL WHERE run_id = ?1", [run_id])?;
    tx.execute("DELETE FROM call_measure WHERE item IN (SELECT 'd:' || id FROM detection WHERE run_id = ?1)", [run_id])?;
    let n = tx.execute("DELETE FROM detection WHERE run_id = ?1", [run_id])?;
    tx.execute("DELETE FROM run WHERE id = ?1", [run_id])?;
    tx.commit()?;
    Ok(n)
}

/// Detections to move to another class: a whole class, or single ones.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Which { Class(String), Ids(Vec<i64>) }

/// Give detections of a run another class (name a group, move a stray to another one). Returns each
/// one that changed with the class it had. What a species model said is not rewritten.
pub fn move_class(cat: &mut Catalog, run_id: i64, which: Which, to: &str) -> Result<Vec<(i64, String)>> {
    let to = to.trim();
    let tx = cat.conn.transaction()?;
    let kind: Option<String> = tx.query_row("SELECT kind FROM run WHERE id = ?1", [run_id], |r| r.get(0)).optional()?;
    if to.is_empty() || kind.is_none_or(|k| k == "inference") { return Ok(vec![]); }
    let row = |r: &rusqlite::Row| Ok((r.get(0)?, r.get(1)?));
    let old: Vec<(i64, String)> = match which {
        Which::Class(c) => tx.prepare("SELECT id, class FROM detection WHERE run_id = ?1 AND class = ?2")?.query_map(params![run_id, c], row)?.collect::<std::result::Result<_, _>>()?,
        Which::Ids(ids) => {
            let mut st = tx.prepare("SELECT id, class FROM detection WHERE run_id = ?1 AND id = ?2")?;
            let mut out = Vec::new();
            for id in ids { if let Some(x) = st.query_row(params![run_id, id], row).optional()? { out.push(x); } }
            out
        }
    }.into_iter().filter(|x: &(i64, String)| x.1 != to).collect();
    {
        let mut st = tx.prepare("UPDATE detection SET class = ?2 WHERE id = ?1")?;
        for (id, _) in &old { st.execute(params![id, to])?; }
    }
    tx.commit()?;
    Ok(old)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub id: i64, pub kind: String, pub model: String, pub model_version: Option<String>, pub params_json: Option<String>,
    pub created_at: i64, pub recordings: i64, pub detections: i64,
}

pub fn list_runs(cat: &Catalog) -> Result<Vec<RunInfo>> {
    let mut st = cat.conn.prepare(
        "SELECT id, kind, model, model_version, params_json, created_at,
           (SELECT COUNT(*) FROM run_coverage c WHERE c.run_id = run.id),
           (SELECT COUNT(*) FROM detection d WHERE d.run_id = run.id)
         FROM run ORDER BY created_at DESC")?;
    let v = st.query_map([], |r| Ok(RunInfo {
        id: r.get(0)?, kind: r.get(1)?, model: r.get(2)?, model_version: r.get(3)?, params_json: r.get(4)?,
        created_at: r.get(5)?, recordings: r.get(6)?, detections: r.get(7)?,
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(v)
}

// ── Jobs ──────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    pub id: i64, pub uid: String, pub kind: String, pub target_json: String, pub params_json: Option<String>,
    pub status: String, pub progress: f64, pub created_at: i64, pub started_at: Option<i64>, pub finished_at: Option<i64>,
    pub errors: i64,
}

pub fn create_job(cat: &Catalog, kind: &str, target_json: &str, params_json: &str) -> Result<i64> {
    cat.conn.execute(
        "INSERT INTO job(uid, kind, target_json, params_json, status, progress, created_at) VALUES (?1, ?2, ?3, ?4, 'queued', 0, ?5)",
        params![new_uid(), kind, target_json, params_json, now_ms()])?;
    Ok(cat.conn.last_insert_rowid())
}

pub fn set_job(cat: &Catalog, id: i64, status: &str, progress: f64) -> Result<()> {
    let ts = now_ms();
    cat.conn.execute(
        "UPDATE job SET status = ?2, progress = ?3,
           started_at = CASE WHEN ?2 = 'running' AND started_at IS NULL THEN ?4 ELSE started_at END,
           finished_at = CASE WHEN ?2 IN ('done', 'failed', 'cancelled') THEN ?4 ELSE NULL END
         WHERE id = ?1", params![id, status, progress, ts])?;
    Ok(())
}

/// An error for one recording (the job goes on).
pub fn job_error(cat: &Catalog, id: i64, recording_id: Option<i64>, message: &str) -> Result<()> {
    let asset: Option<i64> = match recording_id {
        Some(r) => cat.conn.query_row("SELECT asset_id FROM recording WHERE id = ?1", [r], |x| x.get(0)).optional()?.flatten(),
        None => None,
    };
    cat.conn.execute("INSERT INTO job_error(job_id, asset_id, message) VALUES (?1, ?2, ?3)", params![id, asset, message])?;
    Ok(())
}

pub fn job(cat: &Catalog, id: i64) -> Result<Option<JobInfo>> {
    Ok(list_jobs_where(cat, "WHERE j.id = ?1", params![id])?.into_iter().next())
}

pub fn list_jobs(cat: &Catalog) -> Result<Vec<JobInfo>> { list_jobs_where(cat, "", params![]) }

fn list_jobs_where(cat: &Catalog, w: &str, p: &[&dyn rusqlite::ToSql]) -> Result<Vec<JobInfo>> {
    let mut st = cat.conn.prepare(&format!(
        "SELECT j.id, j.uid, j.kind, j.target_json, j.params_json, j.status, j.progress, j.created_at, j.started_at, j.finished_at,
           (SELECT COUNT(*) FROM job_error e WHERE e.job_id = j.id)
         FROM job j {w} ORDER BY j.created_at DESC, j.id DESC"))?;
    let v = st.query_map(p, |r| Ok(JobInfo {
        id: r.get(0)?, uid: r.get(1)?, kind: r.get(2)?, target_json: r.get(3)?, params_json: r.get(4)?, status: r.get(5)?,
        progress: r.get(6)?, created_at: r.get(7)?, started_at: r.get(8)?, finished_at: r.get(9)?, errors: r.get(10)?,
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(v)
}

/// Next job to run (oldest queued).
pub fn next_queued(cat: &Catalog) -> Result<Option<JobInfo>> {
    Ok(list_jobs_where(cat, "WHERE j.status = 'queued'", params![])?.into_iter().last())
}

/// After a crash or quit: running jobs go back to the queue (runs skip what they covered), exports end.
pub fn requeue_interrupted(cat: &Catalog) -> Result<usize> {
    // an export would write everything a second time beside the files that are there: the user starts it again
    let exports = cat.conn.prepare("SELECT id, progress FROM job WHERE status = 'running' AND kind = 'export'")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<Vec<(i64, f64)>, _>>()?;
    for (id, progress) in exports {
        set_job(cat, id, "cancelled", progress)?;
        job_error(cat, id, None, "Stopped when SignaVis was closed. The files written until then are complete.")?;
    }
    Ok(cat.conn.execute("UPDATE job SET status = 'queued' WHERE status = 'running'", [])?)
}

pub fn job_errors(cat: &Catalog, id: i64) -> Result<Vec<(Option<String>, String)>> {
    let mut st = cat.conn.prepare(
        "SELECT a.rel_path, e.message FROM job_error e LEFT JOIN asset a ON a.id = e.asset_id WHERE e.job_id = ?1 ORDER BY e.rowid")?;
    let v = st.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(p: &str) -> RunSpec {
        RunSpec { kind: "inference".into(), model: "BirdNET+ V3.0".into(), model_version: Some("3.0".into()), params_json: p.into() }
    }

    fn rec(cat: &Catalog) -> i64 {
        cat.conn.execute("INSERT INTO recording(uid, source, start_ms) VALUES (?1, 'url', 0)", [new_uid()]).unwrap();
        cat.conn.last_insert_rowid()
    }

    #[test]
    fn same_spec_same_run_and_coverage() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let a = ensure_run(&cat, &spec(r#"{"min":0.25}"#)).unwrap();
        assert_eq!(ensure_run(&cat, &spec(r#"{"min":0.25}"#)).unwrap(), a);
        assert_ne!(ensure_run(&cat, &spec(r#"{"min":0.1}"#)).unwrap(), a);
        let (r1, r2) = (rec(&cat), rec(&cat));
        assert_eq!(uncovered(&cat, a, &[r1, r2]).unwrap(), vec![r1, r2]);
        let d = Det { t0: 0.0, t1: 3.0, f0: None, f1: None, class: "Dryocopus martius".into(), score: 0.9 };
        store_results(&mut cat, a, r1, &[d.clone(), Det { class: "Parus major".into(), ..d.clone() }]).unwrap();
        assert_eq!(uncovered(&cat, a, &[r1, r2]).unwrap(), vec![r2]);
        let before = last_detection_id(&cat.conn).unwrap();
        // again for the same recording: replaced, not doubled
        store_results(&mut cat, a, r1, &[d]).unwrap();
        assert!(last_detection_id(&cat.conn).unwrap() > before, "ids of replaced detections are not reused");
        let runs = list_runs(&cat).unwrap();
        let info = runs.iter().find(|r| r.id == a).unwrap();
        assert_eq!((info.recordings, info.detections), (1, 1));
        // empty result still counts as covered
        store_results(&mut cat, a, r2, &[]).unwrap();
        assert!(uncovered(&cat, a, &[r1, r2]).unwrap().is_empty());
    }

    /// Catalogs hold runs under these keys: a change would make every recording be computed again.
    #[test]
    fn birdnet_run_keys_stay_the_same() {
        let p = BirdnetParams::default();
        let s = p.spec("BirdNET+ V3.0", true);
        assert_eq!(s.params_json, r#"{"geo":0.03,"minConfidence":0.25,"overlap":0.0}"#);
        assert_eq!(s.key(), "run-063964932feb7344");
        assert_eq!(p.spec("BirdNET+ V3.0", false).params_json, BirdnetParams { use_geo: false, ..p }.spec("BirdNET+ V3.0", true).params_json);
    }

    #[test]
    fn job_lifecycle_and_requeue() {
        let cat = Catalog::open_in_memory().unwrap();
        let j1 = create_job(&cat, "birdnet", "{}", "{}").unwrap();
        let j2 = create_job(&cat, "birdnet", "{}", "{}").unwrap();
        assert_eq!(next_queued(&cat).unwrap().unwrap().id, j1);   // oldest first
        set_job(&cat, j1, "running", 0.5).unwrap();
        assert_eq!(next_queued(&cat).unwrap().unwrap().id, j2);
        // "crash": running goes back to queued
        assert_eq!(requeue_interrupted(&cat).unwrap(), 1);
        assert_eq!(job(&cat, j1).unwrap().unwrap().status, "queued");
        set_job(&cat, j1, "done", 1.0).unwrap();
        let j = job(&cat, j1).unwrap().unwrap();
        assert!(j.finished_at.is_some() && j.started_at.is_some());   // ran before the requeue
        job_error(&cat, j2, None, "decode failed").unwrap();
        assert_eq!(job(&cat, j2).unwrap().unwrap().errors, 1);
        assert_eq!(job_errors(&cat, j2).unwrap()[0].1, "decode failed");
        // an export does not start over: its files would all be there twice
        let j3 = create_job(&cat, "export", "{}", "{}").unwrap();
        set_job(&cat, j3, "running", 0.4).unwrap();
        assert_eq!(requeue_interrupted(&cat).unwrap(), 0);
        let j = job(&cat, j3).unwrap().unwrap();
        assert_eq!((j.status.as_str(), j.progress, j.errors), ("cancelled", 0.4, 1));
    }

    #[test]
    fn target_takes_site_position_when_own_is_missing() {
        let cat = Catalog::open_in_memory().unwrap();
        cat.conn.execute("INSERT INTO site(uid, name, lat, lon) VALUES ('s', 'Site 2', 51.9, 8.5)", []).unwrap();
        let sid = cat.conn.last_insert_rowid();
        cat.conn.execute("INSERT INTO recording(uid, source, start_ms, site_id) VALUES ('r1', 'url', 1000, ?1)", [sid]).unwrap();
        let r1 = cat.conn.last_insert_rowid();
        cat.conn.execute("INSERT INTO recording(uid, source, start_ms, site_id, lat, lon) VALUES ('r2', 'url', 1000, ?1, 1.0, 2.0)", [sid]).unwrap();
        let r2 = cat.conn.last_insert_rowid();
        let t1 = target(&cat, r1).unwrap().unwrap();
        assert_eq!((t1.lat, t1.lon), (Some(51.9), Some(8.5)));
        let t2 = target(&cat, r2).unwrap().unwrap();
        assert_eq!((t2.lat, t2.lon), (Some(1.0), Some(2.0)));
    }

    /// The location filter leaves species out by place and week: results of another place are not final.
    #[test]
    fn moved_recordings_are_computed_again_with_the_location_filter() {
        use crate::entities::{SiteFields, save_site};
        let mut cat = Catalog::open_in_memory().unwrap();
        let at = |lat, lon| SiteFields { name: "S".into(), lat, lon, ..Default::default() };
        let site = save_site(&cat, None, &at(Some(52.0), Some(8.0))).unwrap();
        let (r1, r2) = (rec(&cat), rec(&cat));
        cat.conn.execute("UPDATE recording SET site_id = ?1", [site]).unwrap();
        cat.conn.execute("UPDATE recording SET lat = 47.0, lon = 11.0 WHERE id = ?1", [r2]).unwrap();   // has its own position
        let p = BirdnetParams::default();
        let geo = ensure_run(&cat, &p.spec("m", true)).unwrap();
        let all = ensure_run(&cat, &BirdnetParams { use_geo: false, ..p }.spec("m", true)).unwrap();
        for r in [r1, r2] {
            let place = target(&cat, r).unwrap().unwrap().place();
            store_results_at(&mut cat, geo, r, &[], Some(&place)).unwrap();
            store_results(&mut cat, all, r, &[]).unwrap();
        }
        let todo = |cat: &Catalog, run| uncovered(cat, run, &[r1, r2]).unwrap();
        assert!(todo(&cat, geo).is_empty());
        save_site(&cat, Some(site), &at(Some(52.0002), Some(8.0))).unwrap();
        assert!(todo(&cat, geo).is_empty(), "20 m make no difference");
        save_site(&cat, Some(site), &at(Some(53.0), Some(8.0))).unwrap();
        assert_eq!((todo(&cat, geo), todo(&cat, all), moved_since(&cat).unwrap()), (vec![r1], vec![], 1));
        save_site(&cat, Some(site), &at(None, None)).unwrap();
        assert_eq!(todo(&cat, geo), vec![r1]);
        save_site(&cat, Some(site), &at(Some(52.0), Some(8.0))).unwrap();
        assert_eq!((todo(&cat, geo), moved_since(&cat).unwrap()), (vec![], 0), "back again: the results hold");
        cat.conn.execute("UPDATE recording SET start_ms = 90 * 86400000 WHERE id = ?1", [r2]).unwrap();
        assert_eq!(todo(&cat, geo), vec![r2], "another week");
        // from before places were noted
        cat.conn.execute("UPDATE run_coverage SET place = NULL", []).unwrap();
        assert!(todo(&cat, geo).is_empty());
        backfill_places(&cat.conn).unwrap();
        save_site(&cat, Some(site), &at(Some(53.0), Some(8.0))).unwrap();
        assert_eq!((todo(&cat, geo), todo(&cat, all)), (vec![r1], vec![]));
    }
}

#[cfg(test)]
mod fk_tests {
    use super::*;
    /// Deleting a run drops its coverage and detections (ON DELETE CASCADE needs foreign keys on).
    #[test]
    fn deleting_a_run_cascades() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let fk: i64 = cat.conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1, "foreign keys must be on");
        let run = ensure_run(&cat, &RunSpec { kind: "inference".into(), model: "m".into(), model_version: None, params_json: "{}".into() }).unwrap();
        cat.conn.execute("INSERT INTO recording(uid, source) VALUES ('r', 'url')", []).unwrap();
        let rec = cat.conn.last_insert_rowid();
        store_results(&mut cat, run, rec, &[Det { t0: 0.0, t1: 3.0, f0: None, f1: None, class: "x".into(), score: 0.5 }]).unwrap();
        cat.conn.execute("DELETE FROM run WHERE id = ?1", [run]).unwrap();
        let left: i64 = cat.conn.query_row("SELECT (SELECT COUNT(*) FROM run_coverage) + (SELECT COUNT(*) FROM detection)", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn a_deleted_run_leaves_the_labels() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let run = ensure_run(&cat, &RunSpec { kind: "detector".into(), model: "m".into(), model_version: None, params_json: "{}".into() }).unwrap();
        cat.conn.execute("INSERT INTO recording(uid, source) VALUES ('r', 'url')", []).unwrap();
        let rec = cat.conn.last_insert_rowid();
        store_results(&mut cat, run, rec, &[Det { t0: 0.0, t1: 3.0, f0: None, f1: None, class: "x".into(), score: 0.5 }]).unwrap();
        let det: i64 = cat.conn.query_row("SELECT id FROM detection", [], |r| r.get(0)).unwrap();
        cat.conn.execute("INSERT INTO call_measure(item, box, v) VALUES ('d:' || ?1, 'b', 1), ('l:a', 'b', 1)", [det]).unwrap();
        cat.conn.execute("INSERT INTO label_set(uid, name, kind, created_at, updated_at) VALUES ('own', 'Mine', 'annotation', 0, 0)", []).unwrap();
        cat.conn.execute("INSERT INTO label(uid, label_set_id, recording_id, t0, t1, class, polarity, source, run_id, detection_id, extra_json, created_at, updated_at)
                          VALUES ('a', last_insert_rowid(), ?1, 0, 3, 'x', 'present', 'accepted', ?2, ?3, json_object('adoptedFrom', json_object('id', 'det:' || ?3, 'setId', 'run:u'), 'tags', json('{}')), 0, 0)", params![rec, run, det]).unwrap();
        assert_eq!(delete_run(&mut cat, run).unwrap(), 1);
        // the app saves the label as it has it: the id must not lead to a later detection that gets it
        assert_eq!(cat.conn.query_row("SELECT extra_json FROM label", [], |r| r.get::<_, String>(0)).unwrap(), r#"{"adoptedFrom":{"id":null,"setId":"run:u"},"tags":{}}"#);
        let left: (i64, i64, i64, Option<i64>) = cat.conn.query_row("SELECT (SELECT COUNT(*) FROM run), (SELECT COUNT(*) FROM call_measure), (SELECT COUNT(*) FROM label), run_id FROM label",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
        assert_eq!(left, (0, 1, 1, None));
    }

    /// A label names the detection it came from (`det:<id>` in the editor): the id must never become another detection.
    #[test]
    fn ids_of_removed_detections_do_not_come_back() {
        let mut cat = Catalog::open_in_memory().unwrap();
        cat.conn.execute("INSERT INTO recording(uid, source) VALUES ('r', 'url')", []).unwrap();
        let rec = cat.conn.last_insert_rowid();
        let find = |cat: &mut Catalog, model: &str, class: &str| -> (i64, i64) {
            let run = ensure_run(cat, &RunSpec { kind: "detector".into(), model: model.into(), model_version: None, params_json: "{}".into() }).unwrap();
            store_results(cat, run, rec, &[Det { t0: 0.0, t1: 3.0, f0: None, f1: None, class: class.into(), score: 0.5 }]).unwrap();
            (run, cat.conn.query_row("SELECT id FROM detection WHERE run_id = ?1", [run], |r| r.get(0)).unwrap())
        };
        let (run, owl) = find(&mut cat, "a", "owl");
        delete_run(&mut cat, run).unwrap();
        let (_, wren) = find(&mut cat, "b", "wren");
        assert_ne!(owl, wren);
    }

    #[test]
    fn older_catalogs_stop_reusing_ids_as_well() {
        let dir = std::env::temp_dir().join(format!("aw-det-ids-{}", crate::new_uid()));
        let file = dir.join("catalog.sqlite");
        {
            let cat = Catalog::open(&file).unwrap();
            cat.conn.execute_batch("PRAGMA foreign_keys = OFF; DROP TABLE detection;
                CREATE TABLE detection (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
                    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE, t0 REAL NOT NULL, t1 REAL NOT NULL, f0 REAL, f1 REAL,
                    class TEXT NOT NULL, score REAL NOT NULL, review TEXT);
                INSERT INTO recording(id, uid, source) VALUES (1, 'r', 'url');
                INSERT INTO run(id, uid, kind, model, status, created_at) VALUES (1, 'u', 'detector', 'm', 'open', 0);
                INSERT INTO detection VALUES (7, 1, 1, 0, 3, NULL, NULL, 'owl', 0.5, 'unsure');
                INSERT INTO label_set(id, uid, name, kind, created_at, updated_at) VALUES (1, 'own', 'Mine', 'annotation', 0, 0);
                INSERT INTO label(uid, label_set_id, recording_id, t0, t1, class, polarity, source, run_id, detection_id, extra_json, created_at, updated_at) VALUES
                    ('a', 1, 1, 0, 3, 'owl', 'present', 'accepted', 1, 7, '{\"adoptedFrom\":{\"id\":\"det:7\"}}', 0, 0),
                    ('b', 1, 1, 3, 6, 'owl', 'present', 'accepted', NULL, NULL, '{\"adoptedFrom\":{\"id\":\"det:90\"}}', 0, 0),
                    ('c', 1, 1, 3, 6, 'owl', 'present', 'accepted', NULL, NULL, '{\"adoptedFrom\":{\"id\":null}}', 0, 0),
                    ('d', 1, 1, 3, 6, 'owl', 'present', 'manual', NULL, NULL, NULL, 0, 0);").unwrap();
        }
        for _ in 0..2 {   // the second time there is nothing left to do
            let cat = Catalog::open(&file).unwrap();
            let kept: (i64, String, String, i64) = cat.conn.query_row("SELECT d.id, d.class, d.review, l.detection_id FROM detection d JOIN label l ON l.uid = 'a'", [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
            assert_eq!(kept, (7, "owl".into(), "unsure".into(), 7));
            let n: (i64, i64, i64) = cat.conn.query_row("SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'detection'),
                (SELECT COUNT(*) FROM pragma_foreign_key_check), (SELECT foreign_keys FROM pragma_foreign_keys)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
            assert_eq!(n, (2, 0, 1));
            assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'detection'").unwrap(), 1, "measurements still go with their detection");
        }
        let mut cat = Catalog::open(&file).unwrap();
        store_results(&mut cat, 1, 1, &[Det { t0: 0.0, t1: 3.0, f0: None, f1: None, class: "wren".into(), score: 0.5 }]).unwrap();
        let id: i64 = cat.conn.query_row("SELECT id FROM detection", [], |r| r.get(0)).unwrap();
        assert_eq!(id, 91, "labels still name detections up to 90");
        std::fs::remove_dir_all(&dir).ok();
    }
}
