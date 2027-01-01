//! HTTP interface, `/api/v1`. JSON with camelCase keys; errors are `{"error": "…"}`.

use crate::{App, labels as shared, auth::{Admin, Anyone, Caller, Role, User, Worker}, data, error::{ApiError, unique}, folders, people::{self, Level, allow}, queue::{self, ApiResult, NewJob}};
use aw_catalog::{clip, new_uid, now_ms, profile_spec::ProfileSpec, runs::BirdnetParams, share::{Answer, Change, Row}, thumb::{self, ThumbSpec}};
use axum::{Json, Router, extract::{DefaultBodyLimit, Path, Query, Request, State}, http::{StatusCode, header}, response::{IntoResponse, Response}, routing::{delete, get, patch, post, put}};
use deadpool_postgres::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use signavis_protocol::{ClaimRequest, Delivery, Heartbeat, Release, Task};
use tokio_postgres::types::ToSql;
use tower::ServiceExt as _;

/// Detections of a day-long recording are a few MB.
const DELIVERY_LIMIT: usize = 64 << 20;
const MAX_PAGE: i64 = 1000;
/// Recordings whose ids share a stamp for copies. At most a page.
const BLOCK: i64 = aw_catalog::server::BLOCK;
/// Coverage rows are two numbers each.
const MAX_COVERAGE_PAGE: i64 = 50_000;
/// Recordings per request for results.
const MAX_RESULTS: usize = 200;

pub fn router(app: App) -> Router {
    let api = Router::new()
        .route("/me", get(people::me))
        .route("/tokens", get(people::tokens).post(people::create_token))
        .route("/tokens/{id}", delete(people::delete_token))
        .route("/tokens/{id}/renew", post(people::renew_token))
        .route("/projects/{id}/members", get(people::members))
        .route("/projects/{id}/members/candidates", get(people::candidates))
        .route("/projects/{id}/members/{token}", put(people::set_member).delete(people::remove_member))
        .route("/folders", get(folders::folders))
        .route("/folders/look", post(folders::look))
        .route("/projects", get(projects).post(create_project))
        .route("/projects/{id}/state", get(state))
        .route("/projects/{id}/roots", get(roots).post(create_root))
        .route("/projects/{id}/sites", get(sites))
        .route("/projects/{id}/devices", get(devices))
        .route("/projects/{id}/recordings", get(recordings))
        .route("/projects/{id}/recordings/blocks", get(blocks))
        .route("/projects/{id}/labels", get(labels).post(change_labels).layer(DefaultBodyLimit::max(DELIVERY_LIMIT)))
        .route("/projects/{id}/jobs", get(jobs).post(create_job))
        .route("/projects/{id}/runs", get(runs))
        .route("/roots/{id}/scan", post(scan))
        .route("/sites/{id}", patch(update_site))
        .route("/recordings/{id}/audio", get(audio))
        .route("/recordings/{id}/clip", get(audio_clip))
        .route("/recordings/{id}/picture", get(picture))
        .route("/jobs/{id}", get(job).patch(update_job))
        .route("/jobs/{id}/cancel", post(cancel))
        .route("/jobs/{id}/errors", get(job_errors))
        .route("/runs/{id}/classes", get(run_classes))
        .route("/runs/{id}/detections", get(detections))
        .route("/runs/{id}/coverage", get(coverage))
        .route("/runs/{id}/results", post(results))
        .route("/workers", get(workers))
        .route("/worker/claim", post(claim))
        .route("/worker/tasks/{id}/deliver", post(deliver).layer(DefaultBodyLimit::max(DELIVERY_LIMIT)))
        .route("/worker/tasks/{id}/heartbeat", post(heartbeat))
        .route("/worker/tasks/{id}/release", post(release));
    Router::new().route("/healthz", get(health)).nest("/api/v1", api)
        .layer(tower_http::trace::TraceLayer::new_for_http()).with_state(app)
}

/// Rows of `sql` as JSON objects, keys as the columns are named.
pub async fn list(c: &Client, sql: &str, params: &[&(dyn ToSql + Sync)]) -> ApiResult<Json<Vec<Value>>> {
    Ok(Json(c.query(&format!("SELECT to_jsonb(x) FROM ({sql}) x"), params).await?.iter().map(|r| r.get(0)).collect()))
}
async fn one(c: &Client, what: &'static str, sql: &str, id: i64) -> ApiResult<Json<Value>> {
    list(c, sql, &[&id]).await?.0.pop().map(Json).ok_or(ApiError::NotFound(what))
}
pub fn text(s: &str, what: &str) -> ApiResult<String> {
    let s = s.trim();
    if s.is_empty() || s.len() > 200 || s.contains(char::is_control) { return Err(ApiError::BadRequest(format!("{what}: 1 to 200 characters"))); }
    Ok(s.into())
}

async fn health(State(app): State<App>) -> ApiResult<&'static str> {
    app.pool.get().await?.execute("SELECT 1", &[]).await?;
    Ok("ok")
}

// ── Copies ────────────────────────────────────────────────────────────

/// Of recording `r` with file `a`: other whenever anything about them is.
/// Before the colon, how many of them `/recordings` lists: a copy that got another number read a different state than the stamp.
const RECORDINGS_STAMP: &str = "COUNT(*) FILTER (WHERE a.status = 'ok') || ':' || COALESCE(SUM(hashtextextended(r::text || a::text, 0)), 0)";

/// What a client that keeps a copy of a project (SignaVis Lite) compares with its own: folders, sites and
/// recorders as they are; for the many recordings and results a stamp that changes when any of them does.
/// Read it first and the lists afterwards: what changes in between then shows up the next time.
async fn state(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Value>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    one(&c, "project", &format!(r#"SELECT p.id, p.uid, p.name,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', o.id, 'uid', o.uid, 'name', o.name, 'path', o.path) ORDER BY o.id), '[]') FROM root o WHERE o.project_id = p.id) roots,
        (SELECT COALESCE(jsonb_agg(to_jsonb(s) - 'project_id' ORDER BY s.id), '[]') FROM site s WHERE s.project_id = p.id) sites,
        (SELECT COALESCE(jsonb_agg(to_jsonb(d) - 'project_id' ORDER BY d.id), '[]') FROM device d WHERE d.project_id = p.id) devices,
        (SELECT {RECORDINGS_STAMP} FROM recording r JOIN asset a ON a.id = r.asset_id WHERE r.project_id = p.id) recordings,
        (SELECT COUNT(*) FROM job j WHERE j.project_id = p.id AND j.status IN ('queued', 'running')) "openJobs",
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', u.id, 'uid', u.uid, 'kind', u.kind, 'model', u.model, 'modelVersion', u.model_version, 'paramsJson', u.params_json,
                'createdAt', u.created_at, 'stamp', (SELECT COUNT(*) || ':' || COALESCE(SUM(hashtextextended(v.recording_id || ' ' || v.done_at, 0)), 0) FROM run_coverage v WHERE v.run_id = u.id))
            ORDER BY u.id), '[]') FROM run u WHERE u.project_id = p.id) runs
        FROM project p WHERE p.id = $1"#), project).await
}

/// The same stamp for each [`BLOCK`] ids: `[[block, stamp], …]`. A copy only asks again for the blocks that
/// changed: `/recordings` with `after` = block × 1000 − 1 and `before` = (block + 1) × 1000.
async fn blocks(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<(i64, String)>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    Ok(Json(c.query(&format!("SELECT r.id / {BLOCK} b, {RECORDINGS_STAMP} FROM recording r JOIN asset a ON a.id = r.asset_id WHERE r.project_id = $1 GROUP BY b ORDER BY b"), &[&project]).await?
        .iter().map(|r| (r.get(0), r.get(1))).collect()))
}

// ── Projects, folders, sites ──────────────────────────────────────────

/// For the caller $1, who is an administrator or not ($2). `role`: what they are in it.
const PROJECT: &str = r#"SELECT p.id, p.uid, p.name, p.created_at "createdAt", CASE WHEN $2 THEN 'admin' ELSE m.role END role,
    (SELECT COUNT(*) FROM recording r JOIN asset a ON a.id = r.asset_id WHERE r.project_id = p.id AND a.status = 'ok') recordings,
    (SELECT COUNT(*) FROM project_member x WHERE x.project_id = p.id) members,
    (SELECT COUNT(*) FROM job j WHERE j.project_id = p.id AND j.status IN ('queued', 'running')) "openJobs"
    FROM project p LEFT JOIN project_member m ON m.project_id = p.id AND m.token_id = $1 WHERE ($2 OR m.role IS NOT NULL)"#;

async fn projects(User(who): User, State(app): State<App>) -> ApiResult<Json<Vec<Value>>> {
    list(&app.pool.get().await?, &format!("{PROJECT} ORDER BY p.name"), &[&who.id, &(who.role == Role::Admin)]).await
}

#[derive(Deserialize)]
struct NewProject { name: String }

async fn create_project(Admin(who): Admin, State(app): State<App>, Json(p): Json<NewProject>) -> ApiResult<(StatusCode, Json<Value>)> {
    let c = app.pool.get().await?;
    let id: i64 = c.query_one("INSERT INTO project(uid, name, created_at) VALUES ($1, $2, $3) RETURNING id", &[&new_uid(), &text(&p.name, "name")?, &now_ms()]).await
        .map_err(|e| unique(e, "a project of this name exists"))?.get(0);
    let row = list(&c, &format!("{PROJECT} AND p.id = $3"), &[&who.id, &true, &id]).await?.0.pop().ok_or(ApiError::NotFound("project"))?;
    Ok((StatusCode::CREATED, Json(row)))
}

const ROOT: &str = r#"SELECT o.id, o.uid, o.name, o.path, o.profile,
    (SELECT COUNT(*) FROM asset a WHERE a.root_id = o.id AND a.status = 'ok') recordings FROM root o"#;

async fn roots(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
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

async fn create_root(Admin(who): Admin, State(app): State<App>, Path(project): Path<i64>, Json(r): Json<NewRoot>) -> ApiResult<(StatusCode, Json<Value>)> {
    let path = data::normalize(&r.path).ok_or_else(|| ApiError::BadRequest("path: a folder below the data folder, without “..”".into()))?;
    if !data::resolve(&app.data_dir, &path).await?.is_dir() { return Err(ApiError::BadRequest("path: not a folder".into())); }
    r.profile.build().and_then(|_| r.profile.scan_options()).map_err(|e| ApiError::BadRequest(format!("profile: {e}")))?;
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    let id: i64 = c.query_one("INSERT INTO root(uid, project_id, name, path, profile, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        &[&new_uid(), &project, &text(&r.name, "name")?, &path, &serde_json::to_value(&r.profile)?, &now_ms()]).await
        .map_err(|e| unique(e, "a folder of this name exists in the project"))?.get(0);
    Ok((StatusCode::CREATED, one(&c, "root", &format!("{ROOT} WHERE o.id = $1"), id).await?))
}

/// Queue a scan; if one is waiting or running, that one.
async fn scan(User(who): User, State(app): State<App>, Path(root): Path<i64>) -> ApiResult<(StatusCode, Json<Value>)> {
    let c = app.pool.get().await?;
    allow(&c, &who, "root", root).await?;
    let r = c.query_opt("SELECT project_id, name FROM root WHERE id = $1", &[&root]).await?.ok_or(ApiError::NotFound("root"))?;
    let (project, name): (i64, String) = (r.get(0), r.get(1));
    c.execute("INSERT INTO job(uid, project_id, kind, label, root_id, params, created_by, created_at) VALUES ($1, $2, 'scan', $3, $4, '{}', $5, $6) ON CONFLICT DO NOTHING",
        &[&new_uid(), &project, &name, &root, &who.name, &now_ms()]).await?;
    app.scan_queued.notify_one();
    let id: i64 = c.query_one("SELECT MAX(id) FROM job WHERE kind = 'scan' AND root_id = $1", &[&root]).await?.get(0);
    Ok((StatusCode::ACCEPTED, one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await?))
}

const SITE: &str = r#"SELECT s.id, s.uid, s.name, s.lat, s.lon, s.elevation, s.notes,
    (SELECT COUNT(*) FROM recording r WHERE r.site_id = s.id) recordings FROM site s"#;

async fn sites(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    list(&c, &format!("{SITE} WHERE s.project_id = $1 ORDER BY s.name"), &[&project]).await
}

async fn devices(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    list(&c, "SELECT d.id, d.uid, d.name, d.model, d.serial, d.notes, (SELECT COUNT(*) FROM recording r WHERE r.device_id = d.id) recordings
              FROM device d WHERE d.project_id = $1 ORDER BY d.name", &[&project]).await
}

/// What is left out stays, `null` clears. Coordinates come as a pair: the geo model needs both.
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct SiteUpdate {
    #[serde(deserialize_with = "given")] lat: Option<Option<f64>>,
    #[serde(deserialize_with = "given")] lon: Option<Option<f64>>,
    #[serde(deserialize_with = "given")] elevation: Option<Option<f64>>,
    #[serde(deserialize_with = "given")] notes: Option<Option<String>>,
    /// The values this change starts from: refused (409) if one of them is another by now.
    was: Option<Box<SiteUpdate>>,
}
/// Tells `null` from a field that is not there.
fn given<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> { Option::deserialize(d).map(Some) }

impl SiteUpdate {
    fn position(&self) -> ApiResult<Option<Option<(f64, f64)>>> {
        match (self.lat, self.lon) {
            (None, None) => Ok(None),
            (Some(None), Some(None)) => Ok(Some(None)),
            (Some(Some(lat)), Some(Some(lon))) if (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) => Ok(Some(Some((lat, lon)))),
            (Some(Some(_)), Some(Some(_))) => Err(ApiError::BadRequest("lat/lon out of range".into())),
            _ => Err(ApiError::BadRequest("lat and lon go together".into())),
        }
    }
}

async fn update_site(User(who): User, State(app): State<App>, Path(id): Path<i64>, Json(s): Json<SiteUpdate>) -> ApiResult<Json<Value>> {
    let position = s.position()?;
    if s.notes.iter().flatten().any(|n| n.contains('\0')) || s.elevation.flatten().is_some_and(|e| !e.is_finite()) { return Err(ApiError::BadRequest("elevation: a number, notes: text".into())); }
    let mut c = app.pool.get().await?;
    allow(&c, &who, "site", id).await?;
    let tx = c.transaction().await?;
    // No task is handed out until this is done: none may carry the old position away unseen.
    tx.execute("LOCK TABLE task IN EXCLUSIVE MODE", &[]).await?;
    let old = tx.query_opt("SELECT lat, lon, elevation, notes FROM site WHERE id = $1 FOR UPDATE", &[&id]).await?.ok_or(ApiError::NotFound("site"))?;
    let (lat, lon, elevation, notes): (Option<f64>, Option<f64>, Option<f64>, Option<String>) = (old.get(0), old.get(1), old.get(2), old.get(3));
    let changed = |was: &SiteUpdate| was.lat.is_some_and(|x| x != lat) || was.lon.is_some_and(|x| x != lon) || was.elevation.is_some_and(|x| x != elevation) || was.notes.as_ref().is_some_and(|x| *x != notes);
    if s.was.as_deref().is_some_and(changed) { return Err(ApiError::Conflict("someone else has changed this site in the meantime".into())); }
    let old = lat.zip(lon);
    let new = position.unwrap_or(old);
    // Workers use positions to about 100 m: a smaller correction changes no result.
    let cell = |p: Option<(f64, f64)>| p.map(|(lat, lon)| ((lat * 1000.0).round() as i64, (lon * 1000.0).round() as i64));
    if cell(old) != cell(new) {
        let here: Vec<i64> = tx.query("SELECT id FROM recording WHERE site_id = $1 AND (lat IS NULL OR lon IS NULL)", &[&id]).await?.iter().map(|r| r.get(0)).collect();
        queue::forget_results(&tx, &here, true).await?;
    }
    tx.execute("UPDATE site SET lat = $2, lon = $3, elevation = $4, notes = $5 WHERE id = $1",
        &[&id, &new.map(|p| p.0), &new.map(|p| p.1), &s.elevation.unwrap_or(elevation), &s.notes.unwrap_or(notes)]).await?;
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
struct RecordingQuery { root: Option<i64>, site: Option<i64>, device: Option<i64>, from_ms: Option<i64>, to_ms: Option<i64>, after: Option<i64>, before: Option<i64>, limit: Option<i64>,
    /// With what is known about each file from its path and header.
    #[serde(default)]
    meta: bool,
}

/// Pages: `after` = id of the last row seen. `before`, where offered: only ids below it.
fn page(after: Option<i64>, limit: Option<i64>) -> (i64, i64) { (after.unwrap_or(0), limit.unwrap_or(200).clamp(1, MAX_PAGE)) }

async fn recordings(User(who): User, State(app): State<App>, Path(project): Path<i64>, Query(q): Query<RecordingQuery>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    let v = |x: Option<i64>| x.map(|x| vec![x]);
    let (after, limit) = page(q.after, q.limit);
    let meta = if q.meta { r#", COALESCE((SELECT jsonb_agg(jsonb_build_array(m.key, m.value, m.origin) ORDER BY m.key) FROM meta m WHERE m.recording_id = r.id), '[]') meta"# } else { "" };
    list(&c, &format!(r#"SELECT r.id, r.uid, a.root_id root, a.rel_path path, a.size, a.mtime, a.quick_hash "quickHash", r.duration_s "durationS", r.sample_rate "sampleRate", r.channels,
            r.start_ms "startMs", r.local_offset_min "localOffsetMin", r.header_offset_min "headerOffsetMin", r.wall_ms "wallMs", r.tz, r.site_id site, r.device_id device,
            r.lat, r.lon, r.alt, r.header_error "headerError"{meta}
            {RECORDINGS} AND r.id > $8 AND ($10::bigint IS NULL OR r.id < $10) ORDER BY r.id LIMIT $9"#),
        &[&project, &None::<Vec<i64>>, &v(q.root), &v(q.site), &v(q.device), &q.from_ms, &q.to_ms, &after, &limit, &q.before]).await
}

/// Where the file of a recording is, if the caller may have it.
async fn file_of(app: &App, who: &Caller, id: i64) -> ApiResult<std::path::PathBuf> {
    let c = app.pool.get().await?;
    allow(&c, who, "recording", id).await?;
    let row = c.query_opt("SELECT o.path, a.rel_path FROM recording r JOIN asset a ON a.id = r.asset_id JOIN root o ON o.id = a.root_id WHERE r.id = $1", &[&id]).await?
        .ok_or(ApiError::NotFound("recording"))?;
    drop(c);   // a slow network drive must not hold a connection
    let root: String = row.get(0);
    // The whole folder gone or empty is a mount problem, not a missing recording.
    let away = || ApiError::Unavailable(format!("folder “{root}” is not there or empty: is it mounted?"));
    let folder = data::resolve(&app.data_dir, &root).await.map_err(|e| match e { ApiError::NotFound(_) => away(), e => e })?;
    match data::resolve(&app.data_dir, &data::join(&root, row.get(1))).await {
        Err(ApiError::NotFound(_)) if data::is_empty(&folder).await => Err(away()),
        path => path,
    }
}

/// The file itself; answers Range requests.
async fn audio(Anyone(who): Anyone, State(app): State<App>, Path(id): Path<i64>, req: Request) -> ApiResult<Response> {
    let res = tower_http::services::ServeFile::new(file_of(&app, &who, id).await?).oneshot(req).await?;
    Ok(res.map(axum::body::Body::new))
}

/// Decode a piece of a recording, a few requests at a time: clients ask for whole pages of pictures at once.
async fn decode<T: Send + 'static>(app: &App, who: &Caller, id: i64, f: impl FnOnce(&std::path::Path) -> std::io::Result<T> + Send + 'static) -> ApiResult<T> {
    let path = file_of(app, who, id).await?;
    let permit = app.decoding.clone().acquire_owned().await?;
    let done = tokio::task::spawn_blocking(move || { let _permit = permit; f(&path) }).await?;
    done.map_err(|e| ApiError::Unreadable(e.to_string()))
}

#[derive(Deserialize)]
struct ClipQuery { t0: f64, t1: f64 }

/// A passage as WAV (mono, 16 bit, at most a minute), for listening without the whole file.
async fn audio_clip(User(who): User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<ClipQuery>) -> ApiResult<Response> {
    if !(q.t0.is_finite() && q.t1.is_finite() && q.t1 > q.t0) { return Err(ApiError::BadRequest("t0 and t1: a time range in seconds".into())); }
    let wav = decode(&app, &who, id, move |p| clip::wav(p, q.t0, q.t1)).await?;
    Ok(([(header::CONTENT_TYPE, "audio/wav")], wav).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PictureQuery { w: u32, h: u32, max_hz: f64, t0: Option<f64>, t1: Option<f64> }

/// Spectrogram as the clients draw it: w × h bytes, highest frequency first. The whole recording, or t0 to t1.
async fn picture(User(who): User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<PictureQuery>) -> ApiResult<Response> {
    let range = match (q.t0, q.t1) {
        (None, None) => None,
        (Some(a), Some(b)) if a.is_finite() && b > a && b - a <= clip::MAX_S * 2.0 => Some((a, b)),
        _ => return Err(ApiError::BadRequest("t0 and t1: a time range of at most two minutes".into())),
    };
    let spec = ThumbSpec { w: q.w, h: q.h, max_hz: q.max_hz }.clamp();
    let (data, max_hz) = decode(&app, &who, id, move |p| match range {
        Some((a, b)) => thumb::render_window(p, a, b, spec),
        None => thumb::render(p, spec),
    }).await?;
    Ok(([(header::CONTENT_TYPE, "application/octet-stream".to_string()), (header::HeaderName::from_static("x-width"), spec.w.to_string()),
        (header::HeaderName::from_static("x-height"), spec.h.to_string()), (header::HeaderName::from_static("x-max-hz"), max_hz.to_string())], data).into_response())
}

// ── Jobs ──────────────────────────────────────────────────────────────

const JOB: &str = r#"SELECT j.id, j.uid, j.project_id project, j.kind, j.label, j.params, j.priority, j.status, j.run_id run, j.model, j.total,
    COALESCE(t.done, 0) done, (SELECT COUNT(*) FROM job_error e WHERE e.job_id = j.id) errors, COALESCE(t.workers, 0) workers,
    j.report, j.last_error "lastError", j.created_by "createdBy", j.created_at "createdAt", j.started_at "startedAt", j.finished_at "finishedAt"
    FROM job j LEFT JOIN LATERAL (SELECT SUM(n_done) done, COUNT(*) FILTER (WHERE status = 'leased') workers FROM task WHERE job_id = j.id) t ON true"#;

async fn jobs(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    list(&c, &format!("{JOB} WHERE j.project_id = $1 ORDER BY j.id DESC LIMIT 200"), &[&project]).await
}

async fn job(User(who): User, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "job", id).await?;
    one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await
}

#[derive(Deserialize)]
struct JobUpdate { priority: i32 }

const ORDER: &str = "all projects share the workers: only an administrator can put a job before others";

/// Before or after the other jobs: the next task a worker asks for comes from the highest priority.
async fn update_job(User(who): User, State(app): State<App>, Path(id): Path<i64>, Json(u): Json<JobUpdate>) -> ApiResult<Json<Value>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "job", id).await?;
    if who.role != Role::Admin { return Err(ApiError::Forbidden(ORDER)); }
    if c.execute("UPDATE job SET priority = $2 WHERE id = $1 AND status IN ('queued', 'running')", &[&id, &u.priority]).await? == 0 { return Err(ApiError::Conflict("this job has already ended".into())); }
    one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await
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
    if b.priority > 0 && who.role != Role::Admin { return Err(ApiError::Forbidden(ORDER)); }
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
    allow(&c, &who, "project", project).await?;
    let f = &b.filter;
    let recs: Vec<(i64, Option<f64>)> = c.query(&format!("SELECT r.id, r.duration_s {RECORDINGS} ORDER BY a.root_id, a.rel_path"),
        &[&project, &f.ids, &f.roots, &f.sites, &f.devices, &f.from_ms, &f.to_ms]).await?.iter().map(|r| (r.get(0), r.get(1))).collect();
    if recs.is_empty() { return Err(ApiError::BadRequest("no recordings match".into())); }
    let id = queue::create_job(&mut c, NewJob { project_id: project, kind: &b.kind, label: &label, params: &stored,
        priority: b.priority, created_by: &who.name }, &recs).await?;
    Ok((StatusCode::CREATED, one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await?))
}

async fn cancel(User(who): User, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    let mut c = app.pool.get().await?;
    if allow(&c, &who, "job", id).await? < Level::Manager {
        let own = c.query_opt("SELECT 1 FROM job WHERE id = $1 AND created_by = $2", &[&id, &who.name]).await?.is_some();
        if !own { return Err(ApiError::Forbidden("someone else started this job: only they or a manager of the project can cancel it")); }
    }
    queue::cancel(&mut c, id).await?;
    one(&c, "job", &format!("{JOB} WHERE j.id = $1"), id).await
}

#[derive(Deserialize)]
struct PageQuery { after: Option<i64>, limit: Option<i64> }

async fn job_errors(User(who): User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<PageQuery>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "job", id).await?;
    let (after, limit) = page(q.after, q.limit);
    list(&c, r#"SELECT e.recording_id recording, a.rel_path path, e.message, e.created_at "createdAt" FROM job_error e JOIN recording r ON r.id = e.recording_id
                JOIN asset a ON a.id = r.asset_id WHERE e.job_id = $1 AND e.recording_id > $2 ORDER BY e.recording_id LIMIT $3"#, &[&id, &after, &limit]).await
}

// ── Runs ──────────────────────────────────────────────────────────────

async fn runs(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    list(&c, r#"SELECT u.id, u.uid, u.kind, u.model, u.params_json::jsonb params, u.created_at "createdAt",
                  (SELECT COUNT(*) FROM run_coverage v WHERE v.run_id = u.id) recordings, (SELECT COUNT(*) FROM detection d WHERE d.run_id = u.id) detections
                FROM run u WHERE u.project_id = $1 ORDER BY u.id DESC"#, &[&project]).await
}

/// Detections per class, most first.
async fn run_classes(User(who): User, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "run", id).await?;
    list(&c, r#"SELECT class, COUNT(*) detections, COUNT(DISTINCT recording_id) recordings, MAX(score) "maxScore" FROM detection WHERE run_id = $1
                GROUP BY class ORDER BY COUNT(*) DESC, class"#, &[&id]).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DetectionQuery { class: Option<String>, recording: Option<i64>, min_score: Option<f64>, after: Option<i64>, limit: Option<i64> }

async fn detections(User(who): User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<DetectionQuery>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "run", id).await?;
    let (after, limit) = page(q.after, q.limit);
    list(&c, "SELECT id, recording_id recording, t0, t1, f0, f1, class, score, review FROM detection
              WHERE run_id = $1 AND ($2::text IS NULL OR class = $2) AND ($3::bigint IS NULL OR recording_id = $3) AND ($4::float8 IS NULL OR score >= $4)
                AND id > $5 ORDER BY id LIMIT $6", &[&id, &q.class, &q.recording, &q.min_score, &after, &limit]).await
}

/// Which recordings a run has computed, and when: `[recording, done at]`. Computed again means a new time.
async fn coverage(User(who): User, State(app): State<App>, Path(id): Path<i64>, Query(q): Query<PageQuery>) -> ApiResult<Json<Vec<(i64, i64)>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "run", id).await?;
    let limit = q.limit.unwrap_or(MAX_COVERAGE_PAGE).clamp(1, MAX_COVERAGE_PAGE);
    Ok(Json(c.query("SELECT recording_id, done_at FROM run_coverage WHERE run_id = $1 AND recording_id > $2 ORDER BY recording_id LIMIT $3", &[&id, &q.after.unwrap_or(0), &limit]).await?
        .iter().map(|r| (r.get(0), r.get(1))).collect()))
}

#[derive(Deserialize)]
struct ResultsBody { recordings: Vec<i64> }

/// Everything a run found in these recordings; those it has not computed are left out.
async fn results(User(who): User, State(app): State<App>, Path(id): Path<i64>, Json(b): Json<ResultsBody>) -> ApiResult<Json<Vec<Value>>> {
    if b.recordings.len() > MAX_RESULTS { return Err(ApiError::BadRequest(format!("recordings: at most {MAX_RESULTS}"))); }
    let c = app.pool.get().await?;
    allow(&c, &who, "run", id).await?;
    // Position and time are what they were computed with: a change drops the results that depend on it.
    list(&c, r#"SELECT v.recording_id recording, v.done_at "doneAt", COALESCE(r.lat, s.lat) lat, COALESCE(r.lon, s.lon) lon, r.start_ms "startMs", r.local_offset_min "localOffsetMin",
                  (SELECT COALESCE(jsonb_agg(jsonb_build_object('t0', d.t0, 't1', d.t1, 'f0', d.f0, 'f1', d.f1, 'class', d.class, 'score', d.score) ORDER BY d.id), '[]')
                   FROM detection d WHERE d.recording_id = v.recording_id AND d.run_id = v.run_id) detections
                FROM run_coverage v JOIN recording r ON r.id = v.recording_id LEFT JOIN site s ON s.id = r.site_id WHERE v.run_id = $1 AND v.recording_id = ANY($2) ORDER BY v.recording_id"#, &[&id, &b.recordings]).await
}

// ── Labels ────────────────────────────────────────────────────────────

/// Labels that people of the project share, by change: `after` = last `rev` seen. Without `label`: deleted.
async fn labels(User(who): User, State(app): State<App>, Path(project): Path<i64>, Query(q): Query<PageQuery>) -> ApiResult<Json<Vec<Row>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    let (after, limit) = page(q.after, q.limit);
    Ok(Json(shared::since(&c, project, after, limit).await?))
}

#[derive(Deserialize)]
struct Changes { changes: Vec<Change> }

/// Add, change and delete labels, at most 1000 at a time; one answer each (see `labels.rs`).
async fn change_labels(User(who): User, State(app): State<App>, Path(project): Path<i64>, Json(b): Json<Changes>) -> ApiResult<Json<Vec<Answer>>> {
    let mut c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    Ok(Json(shared::change(&mut c, project, &who.name, &b.changes).await?))
}

// ── Workers ───────────────────────────────────────────────────────────

/// Everyone sees who computes and whether they are busy, but tasks only of their own projects.
async fn workers(User(who): User, State(app): State<App>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    list(&c, r#"SELECT w.id, w.name, w.version, w.capabilities, (EXTRACT(EPOCH FROM w.last_seen) * 1000)::bigint "lastSeen",
                  (SELECT jsonb_agg(jsonb_build_object('task', t.id, 'job', t.job_id, 'recording', t.current_id, 'done', t.n_done, 'total', cardinality(t.recording_ids)))
                   FROM task t JOIN job j ON j.id = t.job_id WHERE t.worker_id = w.id AND t.status = 'leased'
                     AND ($2 OR EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = j.project_id AND m.token_id = $1))) tasks,
                  EXISTS (SELECT 1 FROM task t WHERE t.worker_id = w.id AND t.status = 'leased') busy
                FROM worker w ORDER BY w.name"#, &[&who.id, &(who.role == Role::Admin)]).await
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
