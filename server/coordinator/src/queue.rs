//! The job queue: a job is split into tasks, workers hold tasks under a lease.
//!
//! - Claiming uses `FOR UPDATE SKIP LOCKED`; any number of workers can ask at once.
//! - Every recording is stored on its own, together with its coverage, so nothing is computed twice:
//!   what is left of a task = its recordings without coverage in the run and without an error in the job.
//! - A lease that runs out (worker crashed, unplugged) puts the task back. The recording it was at is the
//!   suspect: after `MAX_LOST` lost leases it is noted as an error and the others go on. Several of those
//!   in a row mean the trouble is not the recordings, and the task fails.
//! - Whoever no longer holds the lease gets `Conflict` and drops the task; that is also how cancelling works.
//!
//! Lock order: task before job, everywhere. Jobs are locked `FOR NO KEY UPDATE`: changing a task row twice in
//! one transaction makes Postgres check its foreign key again, which takes a KEY SHARE lock on the job. Two
//! tasks ending at once would both hold that and wait for each other's before a full `FOR UPDATE`.

use crate::{Result, error::ApiError};
use aw_catalog::{now_ms, runs::BirdnetParams};
use deadpool_postgres::{Client, Transaction};
use signavis_protocol::{Capability, ClaimRequest, Delivery, Outcome, Recording, Release, Task};
use uuid::Uuid;

pub type ApiResult<T> = std::result::Result<T, ApiError>;

/// A task ends at this many recordings or this much audio, whichever comes first: small enough to
/// spread over workers, large enough that claiming costs nothing.
const TASK_RECORDINGS: usize = 50;
const TASK_SECONDS: f64 = 2.0 * 3600.0;
/// Assumed for recordings whose header has not been read yet.
const UNKNOWN_SECONDS: f64 = 600.0;

/// Leases that may run out at the same recording before it is given up.
const MAX_LOST: i32 = 3;
/// Recordings given up in a row before the task fails.
const MAX_GIVEN_UP: i32 = 3;

/// Recordings of a task ($1) that are still to do, in order.
const REMAINING: &str =
    "SELECT x.id FROM task t JOIN job j ON j.id = t.job_id, unnest(t.recording_ids) WITH ORDINALITY x(id, n)
     WHERE t.id = $1
       AND EXISTS (SELECT 1 FROM recording r WHERE r.id = x.id)
       AND NOT EXISTS (SELECT 1 FROM run_coverage c WHERE c.run_id = j.run_id AND c.recording_id = x.id)
       AND NOT EXISTS (SELECT 1 FROM job_error e WHERE e.job_id = j.id AND e.recording_id = x.id)
     ORDER BY x.n";

async fn remaining(tx: &Transaction<'_>, task: i64) -> Result<Vec<i64>> {
    Ok(tx.query(REMAINING, &[&task]).await?.iter().map(|r| r.get(0)).collect())
}

/// Split recordings (id, seconds) into tasks.
fn split(recordings: &[(i64, Option<f64>)]) -> Vec<Vec<i64>> {
    let mut out: Vec<Vec<i64>> = Vec::new();
    let mut seconds = f64::INFINITY;
    for &(id, s) in recordings {
        let s = s.unwrap_or(UNKNOWN_SECONDS);
        if out.last().is_none_or(|t| t.len() >= TASK_RECORDINGS) || seconds + s > TASK_SECONDS {
            out.push(Vec::new());
            seconds = 0.0;
        }
        if let Some(t) = out.last_mut() { t.push(id); }
        seconds += s;
    }
    out
}

pub struct NewJob<'a> {
    pub project_id: i64,
    pub kind: &'a str,
    pub label: &'a str,
    pub params: &'a serde_json::Value,
    pub priority: i32,
    pub created_by: &'a str,
}

/// Queue a job on recordings (id, seconds).
pub async fn create_job(c: &mut Client, job: NewJob<'_>, recordings: &[(i64, Option<f64>)]) -> ApiResult<i64> {
    let tx = c.transaction().await?;
    let id: i64 = tx.query_one(
        "INSERT INTO job(uid, project_id, kind, label, params, priority, total, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
        &[&aw_catalog::new_uid(), &job.project_id, &job.kind, &job.label, job.params, &job.priority, &(recordings.len() as i32), &job.created_by, &now_ms()]).await?.get(0);
    let st = tx.prepare("INSERT INTO task(job_id, recording_ids) VALUES ($1, $2)").await?;
    for ids in split(recordings) { tx.execute(&st, &[&id, &ids]).await?; }
    tx.commit().await?;
    Ok(id)
}

/// The next task for a worker, None when there is nothing it can do.
pub async fn claim(c: &mut Client, req: &ClaimRequest, lease_seconds: u32) -> ApiResult<Option<Task>> {
    let worker: i64 = c.query_one(
        "INSERT INTO worker(name, version, capabilities, last_seen) VALUES ($1, $2, $3, now())
         ON CONFLICT (name) DO UPDATE SET version = excluded.version, capabilities = excluded.capabilities, last_seen = now() RETURNING id",
        &[&req.worker, &req.version, &serde_json::to_value(&req.capabilities)?]).await?.get(0);
    let kinds: Vec<&str> = req.capabilities.iter().map(|c| c.kind.as_str()).collect();
    let models: Vec<&str> = req.capabilities.iter().map(|c| c.model.as_str()).collect();
    loop {
        let tx = c.transaction().await?;
        let Some(row) = tx.query_opt(
            "SELECT t.id, t.job_id, w.kind, w.model FROM task t JOIN job j ON j.id = t.job_id
             JOIN unnest($1::text[], $2::text[]) w(kind, model) ON w.kind = j.kind AND (j.model IS NULL OR j.model = w.model)
             WHERE t.status = 'queued' AND t.not_before <= now() AND j.status IN ('queued', 'running')
             ORDER BY j.priority DESC, j.id, t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED", &[&kinds, &models]).await? else { return Ok(None) };
        let (task, job, kind, model): (i64, i64, String, String) = (row.get(0), row.get(1), row.get(2), row.get(3));
        let Some(cap) = req.capabilities.iter().find(|c| c.kind == kind && c.model == model) else { return Ok(None) };
        // Another worker may have bound the job to its model since the query above.
        let Some(params) = bind(&tx, job, cap).await? else { continue };
        let ids = remaining(&tx, task).await?;
        if ids.is_empty() {
            finish_task(&tx, task, job, "done").await?;
            tx.commit().await?;
            continue;
        }
        let lease = Uuid::new_v4();
        tx.execute(
            "UPDATE task SET status = 'leased', lease = $2, lease_until = now() + make_interval(secs => $3), worker_id = $4, current_id = $5,
               lost = CASE WHEN current_id = $5 THEN lost ELSE 0 END, n_done = cardinality(recording_ids) - $6 WHERE id = $1",
            &[&task, &lease, &(lease_seconds as f64), &worker, &ids[0], &(ids.len() as i32)]).await?;
        let recordings = tx.query(
            "SELECT r.id, o.path, a.rel_path, a.size, r.start_ms, r.local_offset_min,
               CASE WHEN r.lat IS NOT NULL AND r.lon IS NOT NULL THEN r.lat ELSE s.lat END,
               CASE WHEN r.lat IS NOT NULL AND r.lon IS NOT NULL THEN r.lon ELSE s.lon END
             FROM unnest($1::bigint[]) WITH ORDINALITY x(id, n) JOIN recording r ON r.id = x.id JOIN asset a ON a.id = r.asset_id
             JOIN root o ON o.id = a.root_id LEFT JOIN site s ON s.id = r.site_id ORDER BY x.n", &[&ids]).await?
            .iter().map(|r| Recording {
                id: r.get(0), path: crate::data::join(r.get(1), r.get(2)), size: r.get(3), start_ms: r.get(4), local_offset_min: r.get(5),
                lat: r.get(6), lon: r.get(7),
            }).collect();
        tx.commit().await?;
        return Ok(Some(Task { id: task, lease, lease_seconds, job_id: job, kind, params, recordings }));
    }
}

/// Start the job and bind it to the worker's model and its run. None: bound to another model.
async fn bind(tx: &Transaction<'_>, job: i64, cap: &Capability) -> ApiResult<Option<serde_json::Value>> {
    let row = tx.query_one("SELECT project_id, params, model, run_id FROM job WHERE id = $1 FOR NO KEY UPDATE", &[&job]).await?;
    let (project, params, model, run): (i64, serde_json::Value, Option<String>, Option<i64>) = (row.get(0), row.get(1), row.get(2), row.get(3));
    if model.as_ref().is_some_and(|m| *m != cap.model) { return Ok(None); }
    if run.is_none() {
        let spec = serde_json::from_value::<BirdnetParams>(params.clone())?.spec(&cap.model, cap.has_geo);
        let run: i64 = tx.query_one(
            "INSERT INTO run(uid, project_id, kind, model, model_version, params_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (project_id, uid) DO UPDATE SET model = excluded.model RETURNING id",
            &[&spec.key(), &project, &spec.kind, &spec.model, &spec.model_version, &spec.params_json, &now_ms()]).await?.get(0);
        tx.execute("UPDATE job SET run_id = $2, model = $3 WHERE id = $1", &[&job, &run, &cap.model]).await?;
    }
    tx.execute("UPDATE job SET status = 'running', started_at = COALESCE(started_at, $2) WHERE id = $1", &[&job, &now_ms()]).await?;
    Ok(Some(params))
}

/// Lock a task its worker still holds; its job. A lease past its time is fine until the task is given away.
async fn held(tx: &Transaction<'_>, task: i64, lease: Uuid) -> ApiResult<i64> {
    tx.query_opt("SELECT job_id FROM task WHERE id = $1 AND lease = $2 AND status = 'leased' FOR UPDATE", &[&task, &lease]).await?
        .map(|r| r.get(0)).ok_or_else(|| ApiError::Conflict("this task is no longer yours".into()))
}

/// The worker of a task gave a sign of life.
async fn seen(tx: &Transaction<'_>, task: i64) -> ApiResult<()> {
    tx.execute("UPDATE worker SET last_seen = now() WHERE id = (SELECT worker_id FROM task WHERE id = $1)", &[&task]).await?;
    Ok(())
}

pub async fn heartbeat(c: &mut Client, task: i64, lease: Uuid, lease_seconds: u32) -> ApiResult<()> {
    let tx = c.transaction().await?;
    held(&tx, task, lease).await?;
    tx.execute("UPDATE task SET lease_until = now() + make_interval(secs => $2) WHERE id = $1", &[&task, &(lease_seconds as f64)]).await?;
    seen(&tx, task).await?;
    tx.commit().await?;
    Ok(())
}

/// Store one recording. Delivering the same one again changes nothing (the answer to the first try got lost).
pub async fn deliver(c: &mut Client, task: i64, d: &Delivery, lease_seconds: u32) -> ApiResult<()> {
    let tx = c.transaction().await?;
    let job = held(&tx, task, d.lease).await?;
    let left = remaining(&tx, task).await?;
    if !left.contains(&d.recording_id) {
        let known: bool = tx.query_one("SELECT $2 = ANY(recording_ids) FROM task WHERE id = $1", &[&task, &d.recording_id]).await?.get(0);
        if !known { return Err(ApiError::BadRequest("this recording is not part of the task".into())); }
    } else {
        match &d.outcome {
            Outcome::Detections(dets) => {
                let run: i64 = tx.query_one("SELECT run_id FROM job WHERE id = $1", &[&job]).await?.get(0);
                store(&tx, run, d.recording_id, dets).await?;
            }
            Outcome::Error(e) => note_error(&tx, job, d.recording_id, e).await?,
        }
    }
    let left: Vec<i64> = left.into_iter().filter(|&id| id != d.recording_id).collect();
    tx.execute("UPDATE task SET n_done = cardinality(recording_ids) - $2, current_id = $3, lost = 0, given_up = 0, lease_until = now() + make_interval(secs => $4) WHERE id = $1",
        &[&task, &(left.len() as i32), &left.first(), &(lease_seconds as f64)]).await?;
    seen(&tx, task).await?;
    if left.is_empty() { finish_task(&tx, task, job, "done").await?; }
    tx.commit().await?;
    Ok(())
}

async fn store(tx: &Transaction<'_>, run: i64, recording: i64, dets: &[signavis_protocol::Detection]) -> Result<()> {
    let col = |f: fn(&signavis_protocol::Detection) -> f64| dets.iter().map(f).collect::<Vec<f64>>();
    let opt = |f: fn(&signavis_protocol::Detection) -> Option<f64>| dets.iter().map(f).collect::<Vec<Option<f64>>>();
    let class: Vec<&str> = dets.iter().map(|d| d.class.as_str()).collect();
    // Another job on the same run may be storing this recording right now: whoever covers it first wins.
    let first = tx.execute("INSERT INTO run_coverage(run_id, recording_id, done_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", &[&run, &recording, &now_ms()]).await? > 0;
    if !first { return Ok(()); }
    tx.execute(
        "INSERT INTO detection(run_id, recording_id, t0, t1, f0, f1, class, score)
         SELECT $1::bigint, $2::bigint, * FROM unnest($3::float8[], $4::float8[], $5::float8[], $6::float8[], $7::text[], $8::float8[])",
        &[&run, &recording, &col(|d| d.t0), &col(|d| d.t1), &opt(|d| d.f0), &opt(|d| d.f1), &class, &col(|d| d.score)]).await?;
    Ok(())
}

async fn note_error(tx: &Transaction<'_>, job: i64, recording: i64, message: &str) -> Result<()> {
    tx.execute("INSERT INTO job_error(job_id, recording_id, message, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        &[&job, &recording, &message.replace('\0', ""), &now_ms()]).await?;
    Ok(())
}

/// A worker gives a task back: it shuts down, or something around it does not work.
pub async fn release(c: &mut Client, task: i64, r: &Release) -> ApiResult<()> {
    let tx = c.transaction().await?;
    let job = held(&tx, task, r.lease).await?;
    tx.execute("UPDATE task SET status = 'queued', lease = NULL, lease_until = NULL, worker_id = NULL,
                  not_before = now() + make_interval(secs => $2) WHERE id = $1", &[&task, &(r.delay_seconds.min(3600) as f64)]).await?;
    if let Some(reason) = &r.reason { tx.execute("UPDATE job SET last_error = $2 WHERE id = $1", &[&job, &reason.replace('\0', "")]).await?; }
    tx.commit().await?;
    Ok(())
}

/// What these recordings were computed from is no longer true (other audio, another position): forget the
/// results, of all runs or only of those with the location filter. Workers computing them right now lose
/// their task, so that nothing made from the old state arrives later. Call it before changing the recordings.
pub async fn forget_results(tx: &Transaction<'_>, recordings: &[i64], only_geo: bool) -> Result<()> {
    // First the tasks: this waits for deliveries under way, and what they store is then deleted as well.
    tx.execute("SELECT 1 FROM task WHERE status = 'leased' AND recording_ids && $1 ORDER BY id FOR UPDATE", &[&recordings]).await?;
    tx.execute("UPDATE task SET status = 'queued', lease = NULL, lease_until = NULL, worker_id = NULL WHERE status = 'leased' AND recording_ids && $1", &[&recordings]).await?;
    for table in ["detection", "run_coverage"] {
        tx.execute(&format!("DELETE FROM {table} x USING run u WHERE u.id = x.run_id AND x.recording_id = ANY($1) AND (NOT $2 OR u.params_json::jsonb->>'geo' IS NOT NULL)"),
            &[&recordings, &only_geo]).await?;
    }
    Ok(())
}

/// End a task (locked by the caller) and, with the last one, its job.
async fn finish_task(tx: &Transaction<'_>, task: i64, job: i64, status: &str) -> Result<()> {
    tx.execute("UPDATE task SET status = $2, lease = NULL, lease_until = NULL, current_id = NULL,
                  n_done = CASE WHEN $2 = 'done' THEN cardinality(recording_ids) ELSE n_done END WHERE id = $1", &[&task, &status]).await?;
    // The lock comes first: of two tasks ending at once, the second then sees the first one's end.
    tx.execute("SELECT 1 FROM job WHERE id = $1 FOR NO KEY UPDATE", &[&job]).await?;
    tx.execute(
        "UPDATE job SET finished_at = $2, status = CASE WHEN EXISTS (SELECT 1 FROM task WHERE job_id = $1 AND status = 'failed') THEN 'failed' ELSE 'done' END
         WHERE id = $1 AND status IN ('queued', 'running') AND NOT EXISTS (SELECT 1 FROM task WHERE job_id = $1 AND status IN ('queued', 'leased'))",
        &[&job, &now_ms()]).await?;
    Ok(())
}

/// Cancel a job. Workers learn it with their next sign of life; what they delivered stays.
pub async fn cancel(c: &mut Client, job: i64) -> ApiResult<()> {
    let tx = c.transaction().await?;
    tx.execute("UPDATE task SET status = 'cancelled', lease = NULL, lease_until = NULL, current_id = NULL WHERE job_id = $1 AND status IN ('queued', 'leased')", &[&job]).await?;
    let n = tx.execute("UPDATE job SET status = 'cancelled', finished_at = $2 WHERE id = $1 AND status IN ('queued', 'running')", &[&job, &now_ms()]).await?;
    if n == 0 {
        let exists = tx.query_opt("SELECT 1 FROM job WHERE id = $1", &[&job]).await?.is_some();
        return Err(if exists { ApiError::Conflict("this job has already ended".into()) } else { ApiError::NotFound("job") });
    }
    tx.commit().await?;
    Ok(())
}

/// Take back tasks whose lease ran out. Returns how many.
pub async fn reclaim(c: &mut Client) -> Result<usize> {
    let mut n = 0;
    loop {
        let tx = c.transaction().await?;
        let Some(row) = tx.query_opt(
            "SELECT t.id, t.job_id, t.current_id, t.lost + 1, t.given_up, w.name FROM task t LEFT JOIN worker w ON w.id = t.worker_id
             WHERE t.status = 'leased' AND t.lease_until < now() ORDER BY t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED", &[]).await? else { return Ok(n) };
        let (task, job, current, mut lost, mut given_up): (i64, i64, Option<i64>, i32, i32) = (row.get(0), row.get(1), row.get(2), row.get(3), row.get(4));
        let worker: Option<String> = row.get(5);
        tracing::warn!(task, job, recording = current, lost, "lease of {} ran out", worker.as_deref().unwrap_or("a worker"));
        if let (Some(rec), true) = (current, lost >= MAX_LOST) {
            note_error(&tx, job, rec, &format!("given up: the worker disappeared {lost} times while computing it")).await?;
            (lost, given_up) = (0, given_up + 1);
        }
        let left = remaining(&tx, task).await?.len() as i32;
        if left == 0 || given_up >= MAX_GIVEN_UP {
            if left > 0 {
                tx.execute("UPDATE job SET last_error = $2 WHERE id = $1", &[&job, &format!("workers keep disappearing; {left} recordings not computed")]).await?;
            }
            finish_task(&tx, task, job, if left == 0 { "done" } else { "failed" }).await?;
        } else {
            tx.execute("UPDATE task SET status = 'queued', lease = NULL, lease_until = NULL, worker_id = NULL, lost = $2, given_up = $3,
                          n_done = cardinality(recording_ids) - $4, not_before = now() + make_interval(secs => $5) WHERE id = $1",
                &[&task, &lost, &given_up, &left, &(lost as f64 * 5.0)]).await?;
        }
        tx.commit().await?;
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tasks_end_at_fifty_recordings_or_two_hours() {
        let r = |n: i64, s: Option<f64>| (0..n).map(|i| (i, s)).collect::<Vec<_>>();
        let sizes = |v: Vec<Vec<i64>>| v.iter().map(Vec::len).collect::<Vec<_>>();
        assert_eq!(sizes(split(&r(120, Some(60.0)))), [50, 50, 20]);
        assert_eq!(sizes(split(&r(5, Some(3600.0)))), [2, 2, 1]);
        assert_eq!(sizes(split(&r(2, Some(86_400.0)))), [1, 1], "a long recording is a task of its own");
        assert_eq!(sizes(split(&r(13, None))), [12, 1]);
        assert!(split(&[]).is_empty());
        assert_eq!(split(&r(120, Some(60.0))).concat(), (0..120).collect::<Vec<_>>());
    }
}
