//! Who may do what: administrators everything; everyone else what their projects allow.
//!
//! | | member | manager | administrator |
//! |---|---|---|---|
//! | read, label, scan, start jobs, positions of sites | in their projects | in their projects | everywhere |
//! | cancel jobs | their own | all of the project | all |
//! | members of the project | see | add, remove, make managers | everywhere |
//! | projects, folders, access tokens, order of jobs | | | yes |
//!
//! Folders are for administrators alone: whoever could add one would reach every recording below the data
//! folder. So is the order of jobs, because all projects share the workers.
//!
//! Every request for something in a project goes through [`allow`].

use crate::{App, api::{list, text}, auth::{self, Admin, Caller, Role, User}, error::{ApiError, unique}, queue::ApiResult};
use aw_catalog::now_ms;
use axum::{Json, extract::{Path, State}, http::StatusCode};
use deadpool_postgres::Client;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, PartialOrd, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level { Member, Manager }

impl Level {
    fn name(self) -> &'static str { match self { Level::Member => "member", Level::Manager => "manager" } }
}

/// What the caller is in the project that row `id` of `table` belongs to. Not there and not theirs is the same answer.
pub async fn allow(c: &Client, who: &Caller, table: &'static str, id: i64) -> ApiResult<Level> {
    let project = if table == "project" { "id" } else { "project_id" };
    let row = c.query_opt(&format!("SELECT m.role FROM {table} x LEFT JOIN project_member m ON m.project_id = x.{project} AND m.token_id = $2 WHERE x.id = $1"), &[&id, &who.id]).await?
        .ok_or(ApiError::NoAccess(table))?;
    match (who.role, row.get::<_, Option<&str>>(0)) {
        (Role::Admin, _) | (Role::User, Some("manager")) => Ok(Level::Manager),
        // Workers compute for all projects; what they reach is limited by the kind of request.
        (Role::Worker, _) | (Role::User, Some(_)) => Ok(Level::Member),
        (Role::User, None) => Err(ApiError::NoAccess(table)),
    }
}

async fn manage(c: &Client, who: &Caller, project: i64) -> ApiResult<()> {
    if allow(c, who, "project", project).await? < Level::Manager { return Err(ApiError::Forbidden("only a manager of the project can do that")); }
    Ok(())
}

pub async fn me(User(who): User) -> Json<Value> { Json(json!({ "id": who.id, "name": who.name, "role": who.role.name() })) }

// ── Members of a project ──────────────────────────────────────────────

/// With how many of the shared labels each of them edited last, and when.
async fn members_of(c: &Client, project: i64) -> ApiResult<Json<Vec<Value>>> {
    list(c, r#"SELECT t.id, t.name, m.role, m.added_at "addedAt", COALESCE(l.n, 0) labels, l.last "lastLabel" FROM project_member m JOIN api_token t ON t.id = m.token_id
        LEFT JOIN (SELECT updated_by, COUNT(*) n, MAX(updated_at) last FROM label WHERE project_id = $1 AND NOT deleted GROUP BY updated_by) l ON l.updated_by = t.name
        WHERE m.project_id = $1 ORDER BY m.role = 'manager' DESC, t.name"#, &[&project]).await
}

pub async fn members(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    allow(&c, &who, "project", project).await?;
    members_of(&c, project).await
}

/// Names a manager can choose from.
pub async fn candidates(User(who): User, State(app): State<App>, Path(project): Path<i64>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    manage(&c, &who, project).await?;
    list(&c, "SELECT t.id, t.name FROM api_token t WHERE t.role = 'user' AND NOT EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = $1 AND m.token_id = t.id) ORDER BY t.name", &[&project]).await
}

#[derive(Deserialize)]
pub struct Membership { role: Level }

/// Add someone, or change what they are.
pub async fn set_member(User(who): User, State(app): State<App>, Path((project, id)): Path<(i64, i64)>, Json(m): Json<Membership>) -> ApiResult<Json<Vec<Value>>> {
    let c = app.pool.get().await?;
    manage(&c, &who, project).await?;
    let n = c.execute("INSERT INTO project_member(project_id, token_id, role, added_at) SELECT $1, id, $3, $4 FROM api_token WHERE id = $2 AND role = 'user'
        ON CONFLICT (project_id, token_id) DO UPDATE SET role = excluded.role", &[&project, &id, &m.role.name(), &now_ms()]).await?;
    if n == 0 { return Err(ApiError::NotFound("person with the role “user”")); }
    members_of(&c, project).await
}

/// What they labelled stays.
pub async fn remove_member(User(who): User, State(app): State<App>, Path((project, id)): Path<(i64, i64)>) -> ApiResult<StatusCode> {
    let c = app.pool.get().await?;
    manage(&c, &who, project).await?;
    if c.execute("DELETE FROM project_member WHERE project_id = $1 AND token_id = $2", &[&project, &id]).await? == 0 { return Err(ApiError::NotFound("member")); }
    Ok(StatusCode::NO_CONTENT)
}

// ── Access tokens ─────────────────────────────────────────────────────

pub async fn tokens(_: Admin, State(app): State<App>) -> ApiResult<Json<Vec<Value>>> {
    list(&app.pool.get().await?, r#"SELECT t.id, t.name, t.role, t.created_at "createdAt", t.last_seen "lastSeen",
        (SELECT COALESCE(jsonb_agg(p.name ORDER BY p.name), '[]') FROM project_member m JOIN project p ON p.id = m.project_id WHERE m.token_id = t.id) projects
        FROM api_token t ORDER BY t.name"#, &[]).await
}

#[derive(Deserialize)]
pub struct NewToken { name: String, role: Role }

/// The token is in this answer and nowhere else.
pub async fn create_token(_: Admin, State(app): State<App>, Json(t): Json<NewToken>) -> ApiResult<(StatusCode, Json<Value>)> {
    let (token, hash) = auth::new_token()?;
    let name = text(&t.name, "name")?;
    let id: i64 = app.pool.get().await?.query_one("INSERT INTO api_token(name, role, hash, created_at) VALUES ($1, $2, $3, $4) RETURNING id", &[&name, &t.role.name(), &hash, &now_ms()]).await
        .map_err(|e| unique(e, "someone of this name has access already"))?.get(0);
    Ok((StatusCode::CREATED, Json(json!({ "id": id, "name": name, "role": t.role.name(), "token": token }))))
}

/// Another token for the same person: the old one stops working, projects and labels stay.
pub async fn renew_token(_: Admin, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    let (token, hash) = auth::new_token()?;
    let row = app.pool.get().await?.query_opt("UPDATE api_token SET hash = $2, created_at = $3, last_seen = NULL WHERE id = $1 RETURNING name, role", &[&id, &hash, &now_ms()]).await?
        .ok_or(ApiError::NotFound("access"))?;
    Ok(Json(json!({ "id": id, "name": row.get::<_, &str>(0), "role": row.get::<_, &str>(1), "token": token })))
}

pub async fn delete_token(Admin(who): Admin, State(app): State<App>, Path(id): Path<i64>) -> ApiResult<StatusCode> {
    // So there is always an administrator left: the one who asks, if nobody has removed them meanwhile.
    if id == who.id { return Err(ApiError::Conflict("this is your own access: another administrator can remove it".into())); }
    let mut c = app.pool.get().await?;
    let tx = c.transaction().await?;
    let admins = tx.query("SELECT id FROM api_token WHERE role = 'admin' ORDER BY id FOR UPDATE", &[]).await?;
    if !admins.iter().any(|r| r.get::<_, i64>(0) == who.id) { return Err(ApiError::Unauthorized); }
    if tx.execute("DELETE FROM api_token WHERE id = $1", &[&id]).await? == 0 { return Err(ApiError::NotFound("access")); }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
