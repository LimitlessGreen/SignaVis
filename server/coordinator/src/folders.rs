//! Looking around in the data folder before one of its folders becomes part of a project. Nothing is stored.

use crate::{App, auth::Admin, data, error::ApiError, queue::ApiResult};
use aw_catalog::{preview::preview, profile_spec::ProfileSpec, scan::{ScanOptions, scan}, suggest::suggest_for_scan};
use axum::{Json, extract::{Query, State}};
use serde::Deserialize;
use serde_json::{Value, json};

/// Folders named in one answer.
const MAX_FOLDERS: usize = 2000;
/// Audio files a look takes into account: enough to see how they are named, and quick over a network drive.
const LOOK_AT: usize = 5000;
const SUGGESTIONS: usize = 5;
const SAMPLES: usize = 8;

fn below(path: &str) -> ApiResult<String> {
    data::normalize(path).ok_or_else(|| ApiError::BadRequest("path: a folder below the data folder, without “..”".into()))
}

#[derive(Deserialize)]
pub struct FolderQuery { #[serde(default)] path: String }

/// The folders in a folder; "" is the data folder. Links are left out, as in a scan.
pub async fn folders(_: Admin, State(app): State<App>, Query(q): Query<FolderQuery>) -> ApiResult<Json<Value>> {
    let path = below(&q.path)?;
    let dir = data::resolve(&app.data_dir, &path).await?;
    if !dir.is_dir() { return Err(ApiError::BadRequest("path: not a folder".into())); }
    let mut names = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<String>> {
        let mut names = Vec::new();
        for e in std::fs::read_dir(dir)? {
            let e = e?;   // half a list would look like a whole one
            let is_dir = match e.file_type() { Ok(t) => t.is_dir(), Err(e) if e.kind() == std::io::ErrorKind::NotFound => false, Err(e) => return Err(e) };
            if let Some(n) = e.file_name().into_string().ok().filter(|_| is_dir) { names.push(n); }
        }
        names.retain(|n| !n.starts_with(['.', '@', '#']));   // hidden, and what a NAS keeps for itself (@eaDir, #recycle)
        Ok(names)
    }).await?.map_err(|e| ApiError::Unavailable(format!("{path}: {e}")))?;
    names.sort_by_cached_key(|n| n.to_lowercase());
    let more = names.len() > MAX_FOLDERS;
    names.truncate(MAX_FOLDERS);
    Ok(Json(json!({ "path": path, "folders": names, "more": more })))
}

#[derive(Deserialize)]
pub struct Look { path: String, profile: Option<ProfileSpec> }

/// How the audio files of a folder are named: patterns that would fit, and what a profile makes of them.
/// `unreadable`: folders and files that could not be looked at.
pub async fn look(_: Admin, State(app): State<App>, Json(l): Json<Look>) -> ApiResult<Json<Value>> {
    let bad = |e: aw_catalog::pattern::PatternError| ApiError::BadRequest(format!("profile: {e}"));
    let dir = data::resolve(&app.data_dir, &below(&l.path)?).await?;
    if !dir.is_dir() { return Err(ApiError::BadRequest("path: not a folder".into())); }
    let profile = l.profile.as_ref().map(ProfileSpec::build).transpose().map_err(bad)?;
    let options = ScanOptions { max_audio: LOOK_AT, ..l.profile.as_ref().map(ProfileSpec::scan_options).transpose().map_err(bad)?.unwrap_or_default() };
    Ok(Json(tokio::task::spawn_blocking(move || {
        let found = scan(&dir, &options);
        json!({ "files": found.audio.len(), "more": found.stopped, "unreadable": found.errors.len(), "suggestions": suggest_for_scan(&found, SUGGESTIONS), "preview": profile.map(|p| preview(&found, &p, SAMPLES)) })
    }).await?))
}
