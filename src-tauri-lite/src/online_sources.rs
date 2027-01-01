// ═══════════════════════════════════════════════════════════════════════
// online_sources.rs — online folders that stay connected
//
// A WebDAV/Nextcloud folder, once fetched, can stay connected: Lite fetches
// new BirdNET Live sessions every N minutes and imports them, also without a
// window (tray), like the phone receiver. The list is app-wide (app config,
// `online-sources.json`): each entry names its project. Passwords stay in
// the OS keychain (webdav_source.rs); here only address and user.
// Plan: SignaVis-lab/plans/import-sources/plan.md, step 4.
// ═══════════════════════════════════════════════════════════════════════

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt as _;

use crate::webdav_source::SourceInput;

const FILE: &str = "online-sources.json";
/// How often the worker looks for due folders.
const TICK: Duration = Duration::from_secs(60);
/// Shortest interval offered (minutes).
pub const MIN_INTERVAL: u32 = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Connected {
    pub id: String,
    pub project_root: String,
    pub address: String,
    pub user: Option<String>,
    pub name: String,
    /// Minutes between fetches; 0 = only by hand.
    pub interval_min: u32,
    pub last_run_ms: Option<i64>,
    pub last_error: Option<String>,
    /// Sessions the last successful run imported.
    pub last_new: usize,
    /// Sessions imported since connecting.
    pub total_new: usize,
}

impl Default for Connected {
    fn default() -> Self {
        Self { id: String::new(), project_root: String::new(), address: String::new(), user: None, name: String::new(),
               interval_min: 15, last_run_ms: None, last_error: None, last_new: 0, total_new: 0 }
    }
}

impl Connected {
    fn input(&self) -> SourceInput {
        SourceInput { address: self.address.clone(), user: self.user.clone(), password: None, remember: false }
    }
    /// A fetch is due at `now`.
    pub fn due(&self, now: i64) -> bool {
        self.interval_min > 0 && self.last_run_ms.is_none_or(|t| now - t >= self.interval_min as i64 * 60_000)
    }
}

/// Serialises file access and runs (a run by hand and one by the worker never overlap).
#[derive(Default)]
pub struct OnlineState { lock: Mutex<()>, running: Mutex<Vec<String>> }

fn path(app: &AppHandle) -> Option<PathBuf> {
    let dir = crate::data_dir_override().or_else(|| app.path().app_config_dir().ok())?;
    Some(dir.join(FILE))
}

pub fn load(app: &AppHandle) -> Vec<Connected> { path(app).and_then(|p| read_list(&p).ok()).unwrap_or_default() }

/// The stored list; only a missing file is an empty one (an unreadable file must not be replaced).
fn read_list(p: &Path) -> Result<Vec<Connected>, String> {
    match std::fs::read(p) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("{}: {e}", p.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("{}: {e}", p.display())),
    }
}

fn save(app: &AppHandle, v: &[Connected]) -> Result<(), String> {
    let p = path(app).ok_or("no config folder")?;
    if let Some(d) = p.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(v).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// Change the stored list under the lock.
fn update<T>(app: &AppHandle, f: impl FnOnce(&mut Vec<Connected>) -> T) -> Result<T, String> {
    let st = app.state::<OnlineState>();
    let _g = st.lock.lock().map_err(|e| e.to_string())?;
    let mut v = read_list(&path(app).ok_or("no config folder")?)?;
    let r = f(&mut v);
    save(app, &v)?;
    Ok(r)
}

/// Some folder fetches on its own: Lite has work to do without a window.
pub fn has_active(app: &AppHandle) -> bool { load(app).iter().any(|c| c.interval_min > 0) }

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn new_id() -> String {
    let mut b = [0u8; 6];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// What a fetch brought: sessions imported, and what went wrong with the others.
#[derive(Debug, Serialize)]
pub struct Fetched { pub sessions: usize, pub warning: Option<String> }

/// Fetch + import one folder; stores the outcome. `auto`: only if it is still due once claimed.
async fn run_one(app: &AppHandle, id: &str, auto: bool) -> Result<Fetched, String> {
    let st = app.state::<OnlineState>();
    {
        let mut r = st.running.lock().map_err(|e| e.to_string())?;
        if r.iter().any(|x| x == id) { return Err("already fetching".into()); }
        r.push(id.to_string());
    }
    if auto && !load(app).iter().any(|c| c.id == id && c.due(now_ms())) {
        if let Ok(mut r) = st.running.lock() { r.retain(|x| x != id); }
        return Ok(Fetched { sessions: 0, warning: None });
    }
    let res = run_inner(app, id).await;
    if let Ok(mut r) = st.running.lock() { r.retain(|x| x != id); }
    let now = now_ms();
    let _ = update(app, |v| if let Some(c) = v.iter_mut().find(|c| c.id == id) {
        c.last_run_ms = Some(now);
        match &res {
            Ok(f) => { c.last_error = f.warning.clone(); c.last_new = f.sessions; c.total_new += f.sessions; }
            Err(e) => c.last_error = Some(e.clone()),
        }
    });
    res
}

/// "2 files could not be fetched: <first reason>"
pub(crate) fn problem(failed: &[(String, String)], what: &str) -> Option<String> {
    let (f, e) = failed.first()?;
    Some(format!("{} {} {what}: {f}: {e}", failed.len(), if failed.len() == 1 { "file" } else { "files" }))
}

async fn run_inner(app: &AppHandle, id: &str) -> Result<Fetched, String> {
    let c = load(app).into_iter().find(|c| c.id == id).ok_or("online folder not found")?;
    let root = PathBuf::from(&c.project_root);
    if !root.is_dir() { return Err(format!("project folder not found: {}", c.project_root)); }
    let synced = crate::webdav_source::sync(&root, &c.input()).await?;
    if !synced.failed.is_empty() && synced.downloaded == 0 && synced.unchanged == 0 {
        return Err(format!("{} files could not be fetched: {}", synced.failed.len(), synced.failed[0].1));
    }
    let app2 = app.clone();
    let root2 = root.clone();
    let mirror = PathBuf::from(&synced.mirror);
    let report = tauri::async_runtime::spawn_blocking(move || {
        let cat = app2.state::<crate::catalog::CatalogState>().get(&root2.to_string_lossy())?;
        let mut cat = cat.lock().map_err(|e| e.to_string())?;
        crate::catalog::import_birdnet_live_folder(&mut cat, &root2, &mirror)
    }).await.map_err(|e| e.to_string())??;
    let n = report.sessions;
    let warning = [problem(&synced.failed, "could not be fetched"), problem(&report.failed, "could not be imported")]
        .into_iter().flatten().collect::<Vec<_>>().join("; ");
    let ev = crate::drop_server::ImportedEvent { project_root: c.project_root.clone(), report: Some(report), error: None, origin: Some(c.name.clone()) };
    let _ = app.emit("birdnet-live-received", &ev);
    if n > 0 { notify(app, &c, n); }
    Ok(Fetched { sessions: n, warning: (!warning.is_empty()).then_some(warning) })
}

fn notify(app: &AppHandle, c: &Connected, n: usize) {
    if !crate::receiver::load(app).notify { return; }
    let focused = app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
    if focused { return; }
    let project = Path::new(&c.project_root).file_name().map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    let _ = app.notification().builder()
        .title(format!("{n} new {} from {}", if n == 1 { "session" } else { "sessions" }, c.name))
        .body(format!("Imported into {project}"))
        .show();
}

/// Background worker: fetch every due folder, one after the other.
pub fn spawn_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            let now = now_ms();
            for c in load(&app).into_iter().filter(|c| c.due(now)) {
                if let Err(e) = run_one(&app, &c.id, true).await { eprintln!("[online] {}: {e}", c.name); }
            }
        }
    });
}

// ── Commands ─────────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineInfo {
    #[serde(flatten)]
    pub c: Connected,
    pub fetching: bool,
}

fn infos(app: &AppHandle, project_root: &str) -> Vec<OnlineInfo> {
    let running = app.state::<OnlineState>().running.lock().map(|r| r.clone()).unwrap_or_default();
    load(app).into_iter().filter(|c| c.project_root == project_root)
        .map(|c| OnlineInfo { fetching: running.contains(&c.id), c }).collect()
}

#[tauri::command]
pub fn online_sources(app: AppHandle, project_root: String) -> Vec<OnlineInfo> { infos(&app, &project_root) }

/// Keep a folder connected (after a first fetch). The same address + user again only updates it.
#[tauri::command]
pub fn online_connect(app: AppHandle, project_root: String, address: String, user: Option<String>, interval_min: u32) -> Result<Vec<OnlineInfo>, String> {
    let src = crate::webdav_source::resolve_source(&address)?;
    let user = src.user.clone().or(user.filter(|u| !u.trim().is_empty()));
    let interval_min = if interval_min == 0 { 0 } else { interval_min.max(MIN_INTERVAL) };
    let now = now_ms();
    update(&app, |v| {
        if let Some(c) = v.iter_mut().find(|c| c.project_root == project_root && c.user == user
            && crate::webdav_source::resolve_source(&c.address).is_ok_and(|s| s.url == src.url)) {
            c.interval_min = interval_min;
        } else {
            v.push(Connected { id: new_id(), project_root: project_root.clone(), address, user, name: src.name.clone(), interval_min,
                               last_run_ms: Some(now), ..Default::default() });
        }
    })?;
    crate::receiver::refresh_tray(&app);
    Ok(infos(&app, &project_root))
}

#[tauri::command]
pub fn online_set_interval(app: AppHandle, id: String, interval_min: u32) -> Result<(), String> {
    let interval_min = if interval_min == 0 { 0 } else { interval_min.max(MIN_INTERVAL) };
    update(&app, |v| if let Some(c) = v.iter_mut().find(|c| c.id == id) { c.interval_min = interval_min; })?;
    crate::receiver::refresh_tray(&app);
    Ok(())
}

#[tauri::command]
pub async fn online_sync_now(app: AppHandle, id: String) -> Result<Fetched, String> { run_one(&app, &id, false).await }

/// Stop fetching. Imported recordings and the mirror stay; the password stays in the keychain
/// (forgotten in the folder form).
#[tauri::command]
pub fn online_disconnect(app: AppHandle, id: String) -> Result<(), String> {
    update(&app, |v| v.retain(|c| c.id != id))?;
    crate::receiver::refresh_tray(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn due_by_interval() {
        let mut c = Connected { interval_min: 15, ..Default::default() };
        assert!(c.due(0), "never fetched");
        c.last_run_ms = Some(1_000_000);
        assert!(!c.due(1_000_000 + 14 * 60_000));
        assert!(c.due(1_000_000 + 15 * 60_000));
        c.interval_min = 0;
        assert!(!c.due(i64::MAX), "only by hand");
    }

    #[test]
    fn unreadable_list_is_an_error_not_empty() {
        let p = std::env::temp_dir().join(format!("svonline-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&p);
        assert_eq!(read_list(&p).unwrap(), vec![]);
        std::fs::write(&p, "[{\"id\":").unwrap();
        assert!(read_list(&p).is_err());
        std::fs::remove_file(&p).unwrap();
        assert_eq!(problem(&[("a".into(), "x".into()), ("b".into(), "y".into())], "could not be fetched").as_deref(), Some("2 files could not be fetched: a: x"));
        assert_eq!(problem(&[], "z"), None);
    }

    #[test]
    fn old_lists_load_with_defaults() {
        let v: Vec<Connected> = serde_json::from_str(r#"[{"id":"a","projectRoot":"/p","address":"https://x/"}]"#).unwrap();
        assert_eq!((v[0].interval_min, v[0].total_new), (15, 0));
    }
}
