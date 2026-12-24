//! Access tokens: `Authorization: Bearer sv_…`. Only their hash is stored.

use crate::{App, Result, error::ApiError};
use axum::{extract::FromRequestParts, http::{header, request::Parts}};
use deadpool_postgres::Pool;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, clap::ValueEnum)]
pub enum Role {
    /// Projects, folders, everything a user can do.
    Admin,
    /// Read, start and cancel jobs.
    User,
    /// Fetch and deliver tasks, read audio.
    Worker,
}

impl Role {
    pub fn name(self) -> &'static str { match self { Role::Admin => "admin", Role::User => "user", Role::Worker => "worker" } }
    fn parse(s: &str) -> Option<Self> { [Role::Admin, Role::User, Role::Worker].into_iter().find(|r| r.name() == s) }
}

fn hash(token: &str) -> Vec<u8> { Sha256::digest(token.as_bytes()).to_vec() }

/// A new token; an existing one of that name is replaced (the old one stops working).
pub async fn create_token(pool: &Pool, name: &str, role: Role) -> Result<String> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    let token = format!("sv_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>());
    pool.get().await?.execute(
        "INSERT INTO api_token(name, role, hash, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE SET role = excluded.role, hash = excluded.hash, created_at = excluded.created_at",
        &[&name, &role.name(), &hash(&token), &aw_catalog::now_ms()]).await?;
    Ok(token)
}

pub async fn revoke_token(pool: &Pool, name: &str) -> Result<bool> {
    Ok(pool.get().await?.execute("DELETE FROM api_token WHERE name = $1", &[&name]).await? > 0)
}

pub async fn list_tokens(pool: &Pool) -> Result<Vec<(String, String)>> {
    Ok(pool.get().await?.query("SELECT name, role FROM api_token ORDER BY name", &[]).await?.iter().map(|r| (r.get(0), r.get(1))).collect())
}

/// Who is asking.
struct Caller { name: String, role: Role }

impl Caller {
    async fn of(parts: &Parts, app: &App) -> std::result::Result<Self, ApiError> {
        let token = parts.headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer ")).ok_or(ApiError::Unauthorized)?;
        let c = app.pool.get().await?;
        let row = c.query_opt("SELECT name, role FROM api_token WHERE hash = $1", &[&hash(token.trim())]).await?.ok_or(ApiError::Unauthorized)?;
        Ok(Self { name: row.get(0), role: Role::parse(row.get(1)).ok_or(ApiError::Unauthorized)? })
    }
}

macro_rules! guard {
    ($(#[$doc:meta])* $name:ident, $($role:pat_param)|+) => {
        $(#[$doc])*
        pub struct $name(pub String);
        impl FromRequestParts<App> for $name {
            type Rejection = ApiError;
            async fn from_request_parts(parts: &mut Parts, app: &App) -> std::result::Result<Self, ApiError> {
                let c = Caller::of(parts, app).await?;
                match c.role { $($role)|+ => Ok(Self(c.name)), #[allow(unreachable_patterns)] _ => Err(ApiError::Forbidden) }
            }
        }
    };
}
guard!(/** Handler argument: only admins get in. */ Admin, Role::Admin);
guard!(/** Handler argument: people, not workers. */ User, Role::Admin | Role::User);
guard!(/** Handler argument: only workers. */ Worker, Role::Worker);
guard!(/** Handler argument: any valid token. */ Anyone, Role::Admin | Role::User | Role::Worker);
