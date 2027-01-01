//! Access tokens: `Authorization: Bearer sv_…`. Only their hash is stored.

use crate::{App, Result, error::ApiError};
use axum::{extract::FromRequestParts, http::{header, request::Parts}};
use deadpool_postgres::Pool;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, clap::ValueEnum, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Projects, folders, people, and everything in every project.
    Admin,
    /// Works in the projects they are a member of.
    User,
    /// Fetch and deliver tasks, read audio.
    Worker,
}

impl Role {
    pub fn name(self) -> &'static str { match self { Role::Admin => "admin", Role::User => "user", Role::Worker => "worker" } }
    fn parse(s: &str) -> Option<Self> { [Role::Admin, Role::User, Role::Worker].into_iter().find(|r| r.name() == s) }
}

fn hash(token: &str) -> Vec<u8> { Sha256::digest(token.as_bytes()).to_vec() }

/// A new token and what is stored of it.
pub fn new_token() -> Result<(String, Vec<u8>)> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    let token = format!("sv_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>());
    let hash = hash(&token);
    Ok((token, hash))
}

/// A new token; an existing one of that name is replaced (the old one stops working, the projects stay).
pub async fn create_token(pool: &Pool, name: &str, role: Role) -> Result<String> {
    let (token, hash) = new_token()?;
    pool.get().await?.execute(
        "INSERT INTO api_token(name, role, hash, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE SET role = excluded.role, hash = excluded.hash, created_at = excluded.created_at, last_seen = NULL",
        &[&name, &role.name(), &hash, &aw_catalog::now_ms()]).await?;
    Ok(token)
}

pub async fn revoke_token(pool: &Pool, name: &str) -> Result<bool> {
    Ok(pool.get().await?.execute("DELETE FROM api_token WHERE name = $1", &[&name]).await? > 0)
}

pub async fn list_tokens(pool: &Pool) -> Result<Vec<(String, String)>> {
    Ok(pool.get().await?.query("SELECT name, role FROM api_token ORDER BY name", &[]).await?.iter().map(|r| (r.get(0), r.get(1))).collect())
}

/// Make the token a member of the project; both by name. A manager stays one.
pub async fn join(pool: &Pool, name: &str, project: &str) -> Result<()> {
    let n = pool.get().await?.execute("INSERT INTO project_member(project_id, token_id, role, added_at) SELECT p.id, t.id, 'member', $3 FROM project p, api_token t WHERE p.name = $2 AND t.name = $1
        ON CONFLICT (project_id, token_id) DO UPDATE SET role = project_member.role", &[&name, &project, &aw_catalog::now_ms()]).await?;
    if n == 0 { return Err(format!("no project “{project}”").into()); }
    Ok(())
}

pub async fn project_exists(pool: &Pool, name: &str) -> Result<bool> {
    Ok(pool.get().await?.query_opt("SELECT 1 FROM project WHERE name = $1", &[&name]).await?.is_some())
}

/// Who is asking.
#[derive(Debug)]
pub struct Caller { pub id: i64, pub name: String, pub role: Role }

/// `last_seen` is written at most this often per token.
const SEEN_EVERY_MS: i64 = 60_000;

impl Caller {
    async fn of(parts: &Parts, app: &App) -> std::result::Result<Self, ApiError> {
        let token = parts.headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer ")).ok_or(ApiError::Unauthorized)?;
        let c = app.pool.get().await?;
        let row = c.query_opt("SELECT id, name, role, last_seen FROM api_token WHERE hash = $1", &[&hash(token.trim())]).await?.ok_or(ApiError::Unauthorized)?;
        let (id, seen, now): (i64, Option<i64>, i64) = (row.get(0), row.get(3), aw_catalog::now_ms());
        if seen.is_none_or(|t| now - t >= SEEN_EVERY_MS) { c.execute("UPDATE api_token SET last_seen = $2 WHERE id = $1", &[&id, &now]).await?; }
        Ok(Self { id, name: row.get(1), role: Role::parse(row.get(2)).ok_or(ApiError::Unauthorized)? })
    }
}

macro_rules! guard {
    ($(#[$doc:meta])* $name:ident, $($role:pat_param)|+, $why:literal) => {
        $(#[$doc])*
        pub struct $name(pub Caller);
        impl FromRequestParts<App> for $name {
            type Rejection = ApiError;
            async fn from_request_parts(parts: &mut Parts, app: &App) -> std::result::Result<Self, ApiError> {
                let c = Caller::of(parts, app).await?;
                match c.role { $($role)|+ => Ok(Self(c)), #[allow(unreachable_patterns)] _ => Err(ApiError::Forbidden($why)) }
            }
        }
    };
}
guard!(/** Handler argument: only admins get in. */ Admin, Role::Admin, "only an administrator of the server can do that");
guard!(/** Handler argument: people, not workers. */ User, Role::Admin | Role::User, "this is the token of a worker; people need one with the role “user”");
guard!(/** Handler argument: only workers. */ Worker, Role::Worker, "only workers can do that");
guard!(/** Handler argument: any valid token. */ Anyone, Role::Admin | Role::User | Role::Worker, "");
