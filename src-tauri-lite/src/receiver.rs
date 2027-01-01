// ═══════════════════════════════════════════════════════════════════════
// receiver.rs — the app-wide BirdNET Live receiver in the background
//
// One drop server for all projects (drop_server.rs routes uploads by
// invite). Here: its settings (app config, not per project), the tray
// icon while it runs, keeping Lite alive without a window, start at
// login (only the receiver), notifications, and pausing after a quiet
// period. Plan: SignaVis-lab/plans/import-sources/plan.md, step 2.
// ═══════════════════════════════════════════════════════════════════════

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_notification::NotificationExt as _;

const FILE: &str = "receiver.json";
const TRAY_ID: &str = "receiver";
/// Start argument of the login item: only the receiver, no window.
pub const BACKGROUND_ARG: &str = "--background";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReceiverSettings {
    /// Receiving was on when Lite last ran: it starts again with Lite.
    pub enabled: bool,
    pub host: Option<String>,
    pub port: u16,
    /// Projects served (folders); their invites stay in each project.
    pub projects: Vec<String>,
    /// Closing the window keeps Lite running (tray) while receiving.
    pub keep_in_background: bool,
    /// Start only the receiver when the user logs in.
    pub start_at_login: bool,
    pub notify: bool,
    /// Stop after this many days without an upload (0 = never).
    pub pause_after_days: u32,
    /// Days without an upload so far.
    pub quiet: Quiet,
}

/// Days on which Lite received and nothing came. Counted over restarts; days on which Lite did not run do not
/// count, as no phone could upload then.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Quiet {
    days: u32,
    /// Day counted last ("2027-01-31", UTC); empty: counting starts with the next one.
    day: String,
}

impl Quiet {
    /// Count `today`; `active`: time of the newest upload or invite. True if something changed.
    fn count(&mut self, active: Option<&str>, today: &str) -> bool {
        let before = self.clone();
        let active = active.and_then(|a| a.get(..10));
        if self.day.is_empty() || active.is_some_and(|a| a >= self.day.as_str()) { self.days = 0; }
        if !self.day.is_empty() && self.day != today && active != Some(today) { self.days += 1; }
        self.day = today.into();
        *self != before
    }
}

impl Default for ReceiverSettings {
    fn default() -> Self {
        Self { enabled: false, host: None, port: 8787, projects: vec![], keep_in_background: true, start_at_login: false, notify: true, pause_after_days: 14, quiet: Quiet::default() }
    }
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    let dir = crate::data_dir_override().or_else(|| app.path().app_config_dir().ok())?;
    Some(dir.join(FILE))
}

pub fn load(app: &AppHandle) -> ReceiverSettings {
    path(app).and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save(app: &AppHandle, s: &ReceiverSettings) -> Result<(), String> {
    let p = path(app).ok_or("no config folder")?;
    if let Some(d) = p.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

pub fn is_running(app: &AppHandle) -> bool { crate::drop_server::running_info(app).is_some() }

/// Lite stays alive without a window (the last window closed, or started for the receiver only).
/// Online folders that fetch on their own count as background work too.
/// Without a tray icon there would be no way back to the window.
pub fn keeps_app_alive(app: &AppHandle) -> bool { has_work(app) && load(app).keep_in_background && app.tray_by_id(TRAY_ID).is_some() }

/// Something runs in the background: the receiver, or connected online folders.
fn has_work(app: &AppHandle) -> bool { is_running(app) || crate::online_sources::has_active(app) }

/// At start: receive again if it was on. `background`: started at login, no window wanted.
pub fn on_startup(app: &AppHandle, background: bool) -> bool {
    let s = load(app);
    let mut running = false;
    if s.enabled && !s.projects.is_empty() {
        let host = s.host.clone().unwrap_or_else(|| "0.0.0.0".into());
        let projects: Vec<PathBuf> = s.projects.iter().map(PathBuf::from).collect();
        match crate::drop_server::start(app, &projects, &host, s.port) {
            Ok(()) => running = true,
            Err(e) => eprintln!("[receiver] could not start: {e}"),
        }
    }
    refresh_tray(app);
    spawn_watchdog(app.clone());
    // A background start without work has nothing to do in the background: show the window.
    background && (running || crate::online_sources::has_active(app)) && s.keep_in_background && app.tray_by_id(TRAY_ID).is_some()
}

// ── Tray ─────────────────────────────────────────────────────────────────

fn status_line(app: &AppHandle) -> String {
    let rx = match crate::drop_server::running_info(app) {
        Some((host, port, n)) => format!("Receiving at {host}:{port} · {n} {}", if n == 1 { "project" } else { "projects" }),
        None => "Not receiving".into(),
    };
    let online = crate::online_sources::load(app).iter().filter(|c| c.interval_min > 0).count();
    if online == 0 { rx } else { format!("{rx} · {online} online {}", if online == 1 { "folder" } else { "folders" }) }
}

/// Tray icon while receiving (gone when it stops), with a status line and the main actions.
pub fn refresh_tray(app: &AppHandle) {
    if !has_work(app) {
        let _ = app.remove_tray_by_id(TRAY_ID);
        return;
    }
    let build = || -> tauri::Result<Menu<tauri::Wry>> {
        let status = MenuItem::with_id(app, "rx-status", status_line(app), false, None::<&str>)?;
        let open = MenuItem::with_id(app, "rx-open", "Open SignaVis Lite", true, None::<&str>)?;
        let pause = MenuItem::with_id(app, "rx-pause", "Pause receiving", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "rx-quit", "Quit (stops receiving and fetching)", true, None::<&str>)?;
        Menu::with_items(app, &[&status, &PredefinedMenuItem::separator(app)?, &open, &pause, &PredefinedMenuItem::separator(app)?, &quit])
    };
    let Ok(menu) = build() else { return };
    if let Some(t) = app.tray_by_id(TRAY_ID) {
        let _ = t.set_menu(Some(menu));
        let _ = t.set_tooltip(Some(status_line(app)));
        return;
    }
    let mut b = TrayIconBuilder::with_id(TRAY_ID).menu(&menu).tooltip(status_line(app))
        .on_menu_event(|app, e| match e.id().as_ref() {
            "rx-open" => { let _ = crate::open_main_window(app); }
            "rx-pause" => {
                crate::drop_server::stop(app);
                let mut s = load(app);
                s.enabled = false;
                let _ = save(app, &s);
                refresh_tray(app);
                // Nothing keeps Lite alive without a window now.
                if app.get_webview_window("main").is_none() && !has_work(app) { app.exit(0); }
            }
            "rx-quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() { b = b.icon(icon.clone()); }
    if let Err(e) = b.build(app) { eprintln!("[receiver] no tray icon: {e}"); }
}

// ── Events ───────────────────────────────────────────────────────────────

/// Uploads were imported: tell the user when the window is not in front.
pub fn on_imported(app: &AppHandle, ev: &crate::drop_server::ImportedEvent) {
    refresh_tray(app);
    let n = ev.report.as_ref().map_or(0, |r| r.sessions);
    if n == 0 || !load(app).notify { return; }
    let focused = app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
    if focused { return; }
    let project = std::path::Path::new(&ev.project_root).file_name().map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    let _ = app.notification().builder()
        .title(format!("{n} new {} from phones", if n == 1 { "session" } else { "sessions" }))
        .body(format!("Imported into {project}"))
        .show();
}

/// Pause after the configured quiet period: nothing listens on the network longer than needed.
fn spawn_watchdog(app: AppHandle) {
    std::thread::Builder::new().name("receiver-watchdog".into()).spawn(move || loop {
        std::thread::sleep(Duration::from_secs(600));
        let mut s = load(&app);
        if s.pause_after_days == 0 { continue; }
        let Some(active) = crate::drop_server::last_activity(&app) else { continue };
        if s.quiet.count(active.as_deref(), &crate::drop_server::now_iso()[..10]) { let _ = save(&app, &s); }
        if s.quiet.days <= s.pause_after_days || !crate::drop_server::stop_if_quiet(&app, &active) { continue; }
        let mut s = load(&app);
        s.enabled = false;
        let _ = save(&app, &s);
        refresh_tray(&app);
        if s.notify {
            let _ = app.notification().builder().title("Receiving paused")
                .body(format!("No uploads for {} days. Start it again in the library.", s.pause_after_days)).show();
        }
        if app.get_webview_window("main").is_none() && !has_work(&app) { app.exit(0); }
    }).ok();
}

// ── Commands ─────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    keep_in_background: Option<bool>,
    start_at_login: Option<bool>,
    notify: Option<bool>,
    pause_after_days: Option<u32>,
}

#[tauri::command]
pub fn receiver_settings(app: AppHandle) -> ReceiverSettings { load(&app) }

#[tauri::command]
pub fn receiver_set_settings(app: AppHandle, patch: SettingsPatch) -> Result<ReceiverSettings, String> {
    let mut s = load(&app);
    if let Some(v) = patch.keep_in_background { s.keep_in_background = v; }
    if let Some(v) = patch.notify { s.notify = v; }
    if let Some(v) = patch.pause_after_days {
        if s.pause_after_days == 0 { s.quiet = Quiet::default(); }   // not counted while off
        s.pause_after_days = v;
    }
    if let Some(v) = patch.start_at_login {
        let al = app.autolaunch();
        let r = if v { al.enable() } else { al.disable() };
        r.map_err(|e| format!("Start at login: {e}"))?;
        s.start_at_login = v;
    }
    save(&app, &s)?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_days_add_up_over_restarts() {
        let mut q = Quiet::default();
        assert!(q.count(None, "2027-01-30"));
        assert_eq!(q.days, 0, "the first day is not a full one");
        assert!(!q.count(None, "2027-01-30"), "nothing to store until tomorrow");
        q.count(None, "2027-01-31");
        // restart: what was stored goes on
        let mut q: Quiet = serde_json::from_str(&serde_json::to_string(&q).unwrap()).unwrap();
        q.count(None, "2027-02-01");
        assert_eq!(q.days, 2);
        // Lite was off for weeks: one more day, not all of them
        q.count(Some("2027-01-29T10:00:00Z"), "2027-03-20");
        assert_eq!(q.days, 3);
        // an upload starts over, also one of the day counted last, seen only tomorrow
        q.count(Some("2027-03-20T23:00:00Z"), "2027-03-21");
        assert_eq!(q.days, 1);
        q.count(Some("2027-03-21T08:00:00Z"), "2027-03-21");
        assert_eq!(q.days, 0);
    }

    #[test]
    fn older_settings_start_counting() {
        let s: ReceiverSettings = serde_json::from_str(r#"{"enabled":true,"port":8787,"pauseAfterDays":14}"#).unwrap();
        assert_eq!((s.quiet, s.pause_after_days), (Quiet::default(), 14));
    }
}
