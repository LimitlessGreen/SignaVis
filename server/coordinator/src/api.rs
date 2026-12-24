//! HTTP interface, `/api/v1`. JSON with camelCase keys; errors are `{"error": "…"}`.

use crate::{App, auth::{Admin, Anyone, User, Worker}, data, error::{ApiError, unique}, queue::{self, ApiResult, NewJob}};
use aw_catalog::{new_uid, now_ms, profile_spec::ProfileSpec, runs::BirdnetParams};
use axum::{Json, Router, extract::{DefaultBodyLimit, Path, Query, Request, State}, http::StatusCode, response::Response, routing::{get, patch, post}};
use deadpool_postgres::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use signavis_protocol::{ClaimRequest, Delivery, Heartbeat, Release, Task};
use tokio_postgres::types::ToSql;
use tower::ServiceExt as _;

/// Detections of a day-long recording are a few MB.
const DELIVERY_LIMIT: usize = 64 << 20;
const MAX_PAGE: i64 = 1000;

pub fn router(app: App) -> Router {
    let api = Router::new()
        .route("/projects", get(projects).post(create_project))
        .route("/projects/{id}/roots", get(roots).post(create_root))
        .route("/projects/{id}/sites", get(sites))
        .route("/projects/{id}/devices", get(devices))
        .route("/projects/{id}/recordings", get(recordings))
        .route("/projects/{id}/jobs", get(jobs).post(create_job))
        .route("/projects/{id}/runs", get(runs))
        .route("/roots/{id}/scan", post(scan))
        .route("/sites/{id}", patch(update_site))
        .route("/recordings/{id}/audio", get(audio))
        .route("/jobs/{id}", get(job))
        .route("/jobs/{id}/cancel", post(cancel))
        .route("/jobs/{id}/errors", get(job_errors))
        .route("/runs/{id}/classes", get(run_classes))
        .route("/runs/{id}/detections", get(detections))
        .route("/workers", get(workers))
        .route("/worker/claim", post(claim))
        .route("/worker/tasks/{id}/deliver", post(deliver).layer(DefaultBodyLimit::max(DELIVERY_LIMIT)))
        .route("/worker/tasks/{id}/heartbeat", post(heartbeat))
        .route("/worker/tasks/{id}/release", post(release));
    Router::new().route("/healthz", get(health)).nest("/api/v1", api)
        .layer(tower_http::trace::TraceLayer::new_for_http()).with_state(app)
}

/// Rows of `sql` as JSON objects, keys as the columns are named.
async fn list(c: &Client, sql: &str, params: &[&(dyn ToSql + Sync)]) -> ApiResult<Json<Vec<Value>>> {
    Ok(Json(c.query(&format!("SELECT to_jsonb(x) FROM ({sql}) x"), params).await?.iter().map(|r| r.get(0)).collect()))
}
async fn one(c: &Client, what: &'static str, sql: &str, id: i64) -> ApiResult<Json<Value>> {
    list(c, sql, &[&id]).await?.0.pop().map(Json).ok_or(ApiError::NotFound(what))
}
async fn must_exist(c: &Client, table: &'static str, id: i64) -> ApiResult<()> {
    c.query_opt(&format!("SELECT 1 FROM {table} WHERE id = $1"), &[&id]).await?.map(|_| ()).ok_or(ApiError::NotFound(table))
}
fn text(s: &str, what: &str) -> ApiResult<String> {
    let s = s.trim();
    if s.is_empty() || s.len() > 200 || s.contains(char::is_control) { return Err(ApiError::BadRequest(format!("{what}: 1 to 200 characters"))); }
    Ok(s.into())
}

async fn health(State(app): State<App>) -> ApiResult<&'static str> {
    app.pool.get().await?.execute("SELECT 1", &[]).await?;
    Ok("ok")
}

// ── Projects, folders, sites ──────────────────────────────────────────

const PROJECT: &str = r#"SELECT id, uid, name, created_at "createdAt" FROM project"#;

async fn projects(_: User, State(app): State<App>) -> ApiResult<Json<Vec<Value>>> {
    list(&app.pool.get().await?, &format!("{PROJECT} ORDER BY name"), &[]).await
}

#[derive(Deserialize)]
struct NewProject { name: String }

async fn create_project(_: Admin, State(app): State<App>, Json(p): Json<NewProject>) -> ApiResult<(StatusCode, Json<Value>)> {
    let c = app.pool.get().await?;
    let id: i64 = c.query_one("INSERT INTO project(uid, name, created_at) VALUES ($1, $2, $3) RETURNING id", &[&new_uid(), &text(&p.name, "name")?, &now_ms()]).await
        .map_err(|e| unique(e, "a project of this name exists"))?.get(0);
    Ok((StatusCode::CREATED, one(&c, "project", &format!("{PROJECT} WHERE id = $1"), id).await?))
}

const ROOT: &str = r#"SELECT o.id, o.uid, o.name, o.path, o.profile,
    (SELECT COUNT(*) FROM asset a WHERE a.root_id = o.id AND a.status = 'ok') recordings FROM root o"#;

async fn roots(_: User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    list(&c, &format!("{ROOT} WHERE o.project_id = $1 ORDER BY o.name"), &[&project]).await
}

#[derive(Deserialize)]
struct NewRoot {
    name: String,
    /// Below the data folder.
    path: String,
    /// How to read site, recorder and start from the path; none: file names only.
    #[serde(default)]
    profile: ProfileSpec,
}

async fn create_root(_: Admin, State(app): State<App>, Path(project): Path<i64>, Json(r): Json<NewRoot>) -> ApiResult<(StatusCode, Json<Value>)> {
    let path = data::normalize(&r.path).ok_or_else(|| ApiError::BadRequest("path: a folder below the data folder, without “..”".into()))?;
    if !data::resolve(&app.data_dir, &path).await?.is_dir() { return Err(ApiError::BadRequest("path: not a folder".into())); }
    r.profile.build().and_then(|_| r.profile.scan_options()).map_err(|e| ApiError::BadRequest(format!("profile: {e}")))?;
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    let id: i64 = c.query_one("INSERT INTO root(uid, project_id, name, path, profile, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        &[&new_uid(), &project, &text(&r.name, "name")?, &path, &serde_json::to_value(&r.profile)?, &now_ms()]).await
        .map_err(|e| unique(e, "a folder of this name exists in the project"))?.get(0);
    Ok((StatusCode::CREATED, one(&c, "root", &format!("{ROOT} WHERE o.id = $1"), id).await?))
}

/// Queue a scan; if one is waiting or running, that one.
async fn scan(User(who): User, State(app): State<App>, Path(root): Path<i64>) -> ApiResult<(StatusCode, Json<Value>)> {
    let c = app.pool.get().await?;
    let r = c.query_opt("SELECT project_id, name FROM root WHERE id = $1", &[&root]).await?.ok_or(ApiError::NotFound("root"))?;
    let (project, name): (i64, String) = (r.get(0), r.get(1));
    c.execute("INSERT INTO job(uid, project_id, kind, label, root_id, params, created_by, created_at) VALUES ($1, $2, 'scan', $3, $4, '{}', $5, $6) ON CONFLICT DO NOTHING",
        &[&new_uid(), &project, &name, &root, &who, &now_ms()]).await?;
    app.scan_queued.notify_one();
    let id: i64 = c.query_one("SELECT MAX(id) FROM job WHERE kind = 'scan' AND root_id = $1", &[&root]).await?.get(0);
    Ok((StatusCode::ACCEPTED, one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await?))
}

const SITE: &str = r#"SELECT s.id, s.uid, s.name, s.lat, s.lon, s.elevation, s.notes,
    (SELECT COUNT(*) FROM recording r WHERE r.site_id = s.id) recordings FROM site s"#;

async fn sites(_: User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    list(&c, &format!("{SITE} WHERE s.project_id = $1 ORDER BY s.name"), &[&project]).await
}

async fn devices(_: User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    list(&c, "SELECT d.id, d.uid, d.name, d.model, d.serial, d.notes, (SELECT COUNT(*) FROM recording r WHERE r.device_id = d.id) recordings
              FROM device d WHERE d.project_id = $1 ORDER BY d.name", &[&project]).await
}

/// Coordinates come as a pair: the geo model needs both.
#[derive(Deserialize)]
struct SiteUpdate { lat: f64, lon: f64, elevation: Option<f64>, notes: Option<String> }

async fn update_site(_: User, State(app): State<App>, Path(id): Path<i64>, Json(s): Json<SiteUpdate>) -> ApiResult<Json<Value>> {
    if !(-90.0..=90.0).contains(&s.lat) || !(-180.0..=180.0).contains(&s.lon) { return Err(ApiError::BadRequest("lat/lon out of range".into())); }
    let mut c = app.pool.get().await?;
    let tx = c.transaction().await?;
    // No task is handed out until this is done: none may carry the old position away unseen.
    tx.execute("LOCK TABLE task IN EXCLUSIVE MODE", &[]).await?;
    let old = tx.query_opt("SELECT lat, lon FROM site WHERE id = $1 FOR UPDATE", &[&id]).await?.ok_or(ApiError::NotFound("site"))?;
    // Workers use positions to about 100 m: a smaller correction changes no result.
    let cell = |lat: f64, lon: f64| ((lat * 1000.0).round() as i64, (lon * 1000.0).round() as i64);
    if old.get::<_, Option<f64>>(0).zip(old.get(1)).map(|(lat, lon)| cell(lat, lon)) != Some(cell(s.lat, s.lon)) {
        let here: Vec<i64> = tx.query("SELECT id FROM recording WHERE site_id = $1 AND (lat IS NULL OR lon IS NULL)", &[&id]).await?.iter().map(|r| r.get(0)).collect();
        queue::forget_results(&tx, &here, true).await?;
    }
    tx.execute("UPDATE site SET lat = $2, lon = $3, elevation = COALESCE($4, elevation), notes = COALESCE($5, notes) WHERE id = $1", &[&id, &s.lat, &s.lon, &s.elevation, &s.notes]).await?;
    tx.commit().await?;
    one(&c, "site", &format!("{SITE} WHERE s.id = $1"), id).await
}

// ── Recordings ────────────────────────────────────────────────────────

/// Which recordings of a project; everything given must hold. Times are UTC ms, `toMs` excluded.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Filter { ids: Option<Vec<i64>>, roots: Option<Vec<i64>>, sites: Option<Vec<i64>>, devices: Option<Vec<i64>>, from_ms: Option<i64>, to_ms: Option<i64> }

const RECORDINGS: &str = "FROM recording r JOIN asset a ON a.id = r.asset_id
    WHERE r.project_id = $1 AND a.status = 'ok' AND ($2::bigint[] IS NULL OR r.id = ANY($2)) AND ($3::bigint[] IS NULL OR a.root_id = ANY($3))
      AND ($4::bigint[] IS NULL OR r.site_id = ANY($4)) AND ($5::bigint[] IS NULL OR r.device_id = ANY($5))
      AND ($6::bigint IS NULL OR r.start_ms >= $6) AND ($7::bigint IS NULL OR r.start_ms < $7)";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordingQuery { root: Option<i64>, site: Option<i64>, device: Option<i64>, from_ms: Option<i64>, to_ms: Option<i64>, after: Option<i64>, limit: Option<i64> }

/// Pages: `after` = id of the last row seen.
fn page(after: Option<i64>, limit: Option<i64>) -> (i64, i64) { (after.unwrap_or(0), limit.unwrap_or(200).clamp(1, MAX_PAGE)) }

async fn recordings(_: User, State(app): State<App>, Path(project): Path<i64>, Query(q): Query<RecordingQuery>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    let v = |x: Option<i64>| x.map(|x| vec![x]);
    let (after, limit) = page(q.after, q.limit);
    list(&c, &format!(r#"SELECT r.id, r.uid, a.root_id root, a.rel_path path, a.size, r.duration_s "durationS", r.sample_rate "sampleRate", r.channels, r.start_ms "startMs",
            r.local_offset_min "localOffsetMin", r.tz, r.site_id site, r.device_id device, r.lat, r.lon, r.header_error "headerError"
            {RECORDINGS} AND r.id > $8 ORDER BY r.id LIMIT $9"#),
        &[&project, &None::<Vec<i64>>, &v(q.root), &v(q.site), &v(q.device), &q.from_ms, &q.to_ms, &after, &limit]).await
}

/// The file itself; answers Range requests.
async fn audio(_: Anyone, State(app): State<App>, Path(id): Path<i64>, req: Request) -> ApiResult<Response> {
    let row = app.pool.get().await?.query_opt("SELECT o.path, a.rel_path FROM recording r JOIN asset a ON a.id = r.asset_id JOIN root o ON o.id = a.root_id WHERE r.id = $1", &[&id]).await?
        .ok_or(ApiError::NotFound("recording"))?;
    let root: String = row.get(0);
    // The whole folder gone or empty is a mount problem, not a missing recording.
    let away = || ApiError::Unavailable(format!("folder “{root}” is not there or empty: is it mounted?"));
    let folder = data::resolve(&app.data_dir, &root).await.map_err(|e| match e { ApiError::NotFound(_) => away(), e => e })?;
    let path = match data::resolve(&app.data_dir, &data::join(&root, row.get(1))).await {
        Err(ApiError::NotFound(_)) if data::is_empty(&folder).await => return Err(away()),
        path => path?,
    };
    let res = tower_http::services::ServeFile::new(path).oneshot(req).await?;
    Ok(res.map(axum::body::Body::new))
}

// ── Jobs ──────────────────────────────────────────────────────────────

const JOB: &str = r#"SELECT j.id, j.uid, j.project_id project, j.kind, j.label, j.params, j.priority, j.status, j.run_id run, j.model, j.total,
    COALESCE(t.done, 0) done, (SELECT COUNT(*) FROM job_error e WHERE e.job_id = j.id) errors, COALESCE(t.workers, 0) workers,
    j.report, j.last_error "lastError", j.created_by "createdBy", j.created_at "createdAt", j.started_at "startedAt", j.finished_at "finishedAt"
    FROM job j LEFT JOIN LATERAL (SELECT SUM(n_done) done, COUNT(*) FILTER (WHERE status = 'leased') workers FROM task WHERE job_id = j.id) t ON true"#;

async fn jobs(_: User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    list(&c, &format!("{JOB} WHERE j.project_id = $1 ORDER BY j.id DESC LIMIT 200"), &[&project]).await
}

async fn job(_: User, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    one(&app.pool.get().await?, "job", &format!("{JOB} WHERE j.id = $1"), id).await
}

#[derive(Deserialize)]
struct NewJobBody {
    kind: String,
    label: Option<String>,
    #[serde(default)]
    params: Value,
    #[serde(default)]
    filter: Filter,
    #[serde(default)]
    priority: i32,
}

async fn create_job(User(who): User, State(app): State<App>, Path(project): Path<i64>, Json(b): Json<NewJobBody>) -> ApiResult<(StatusCode, Json<Value>)> {
    if b.kind != "birdnet" { return Err(ApiError::BadRequest(format!("unknown kind “{}”", b.kind))); }
    let given = if b.params.is_null() { json!({}) } else { b.params };
    let params: BirdnetParams = serde_json::from_value(given).map_err(|e| ApiError::BadRequest(format!("params: {e}")))?;
    let unit = 0.0..=1.0f32;
    if !(0.0..=2.5).contains(&params.overlap) || !unit.contains(&params.min_confidence) || !unit.contains(&params.geo_threshold) {
        return Err(ApiError::BadRequest("params: overlap 0 to 2.5, minConfidence and geoThreshold 0 to 1".into()));
    }
    // through text: an f32 written directly into a JSON value turns 0.03 into 0.029999999329447746
    let stored: Value = serde_json::from_str(&serde_json::to_string(&params)?)?;
    let label = b.label.map(|l| text(&l, "label")).transpose()?.unwrap_or_else(|| "BirdNET".into());
    let mut c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    let f = &b.filter;
    let recs: Vec<(i64, Option<f64>)> = c.query(&format!("SELECT r.id, r.duration_s {RECORDINGS} ORDER BY a.root_id, a.rel_path"),
        &[&project, &f.ids, &f.roots, &f.sites, &f.devices, &f.from_ms, &f.to_ms]).await?.iter().map(|r| (r.get(0), r.get(1))).collect();
    if recs.is_empty() { return Err(ApiError::BadRequest("no recordings match".into())); }
    let id = queue::create_job(&mut c, NewJob { project_id: project, kind: &b.kind, label: &label, params: &stored,
        priority: b.priority, created_by: &who }, &recs).await?;
    Ok((StatusCode::CREATED, one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await?))
}

async fn cancel(_: User, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    let mut c = app.pool.get().await?;
    queue::cancel(&mut c, id).await?;
    one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await
}

#[derive(Deserialize)]
struct PageQuery { after: Option<i64>, limit: Option<i64> }

async fn job_errors(_: User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<PageQuery>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "job", id).await?;
    let (after, limit) = page(q.after, q.limit);
    list(&c, r#"SELECT e.recording_id recording, a.rel_path path, e.message, e.created_at "createdAt" FROM job_error e JOIN recording r ON r.id = e.recording_id
                JOIN asset a ON a.id = r.asset_id WHERE e.job_id = $1 AND e.recording_id > $2 ORDER BY e.recording_id LIMIT $3"#, &[&id, &after, &limit]).await
}

// ── Runs ──────────────────────────────────────────────────────────────

async fn runs(_: User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "project", project).await?;
    list(&c, r#"SELECT u.id, u.uid, u.kind, u.model, u.params_json::jsonb params, u.created_at "createdAt",
                  (SELECT COUNT(*) FROM run_coverage v WHERE v.run_id = u.id) recordings, (SELECT COUNT(*) FROM detection d WHERE d.run_id = u.id) detections
                FROM run u WHERE u.project_id = $1 ORDER BY u.id DESC"#, &[&project]).await
}

/// Detections per class, most first.
async fn run_classes(_: User, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "run", id).await?;
    list(&c, r#"SELECT class, COUNT(*) detections, COUNT(DISTINCT recording_id) recordings, MAX(score) "maxScore" FROM detection WHERE run_id = $1
                GROUP BY class ORDER BY COUNT(*) DESC, class"#, &[&id]).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DetectionQuery { class: Option<String>, recording: Option<i64>, min_score: Option<f64>, after: Option<i64>, limit: Option<i64> }

async fn detections(_: User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<DetectionQuery>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    must_exist(&c, "run", id).await?;
    let (after, limit) = page(q.after, q.limit);
    list(&c, "SELECT id, recording_id recording, t0, t1, f0, f1, class, score, review FROM detection
              WHERE run_id = $1 AND ($2::text IS NULL OR class = $2) AND ($3::bigint IS NULL OR recording_id = $3) AND ($4::float8 IS NULL OR score >= $4)
                AND id > $5 ORDER BY id LIMIT $6", &[&id, &q.class, &q.recording, &q.min_score, &after, &limit]).await
}

// ── Workers ───────────────────────────────────────────────────────────

async fn workers(_: User, State(app): State<App>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    list(&c, r#"SELECT w.id, w.name, w.version, w.capabilities, (EXTRACT(EPOCH FROM w.last_seen) * 1000)::bigint "lastSeen",
                  (SELECT jsonb_agg(jsonb_build_object('task', t.id, 'job', t.job_id, 'recording', t.current_id, 'done', t.n_done, 'total', cardinality(t.recording_ids)))
                   FROM task t WHERE t.worker_id = w.id AND t.status = 'leased') tasks FROM worker w ORDER BY w.name"#, &[]).await
}

async fn claim(_: Worker, State(app): State<App>, Json(r): Json<ClaimRequest>) -> ApiResult<Json<Option<Task>>> {
    let r = ClaimRequest { worker: text(&r.worker, "worker")?, ..r };
    Ok(Json(queue::claim(&mut app.pool.get().await?, &r, app.lease_seconds).await?))
}
async fn deliver(_: Worker, State(app): State<App>, Path(id): Path<i64>, Json(d): Json<Delivery>) -> ApiResult<StatusCode> {
    queue::deliver(&mut app.pool.get().await?, id, &d, app.lease_seconds).await.map(|_| StatusCode::NO_CONTENT)
}
async fn heartbeat(_: Worker, State(app): State<App>, Path(id): Path<i64>, Json(h): Json<Heartbeat>) -> ApiResult<StatusCode> {
    queue::heartbeat(&mut app.pool.get().await?, id, h.lease, app.lease_seconds).await.map(|_| StatusCode::NO_CONTENT)
}
async fn release(_: Worker, State(app): State<App>, Path(id): Path<i64>, Json(r): Json<Release>) -> ApiResult<StatusCode> {
    queue::release(&mut app.pool.get().await?, id, &r).await.map(|_| StatusCode::NO_CONTENT)
}
