// ═══════════════════════════════════════════════════════════════════════
// SignaVis Lite — desktop shell around the static labeling app.
//
// One instance only: a second start (deep link, "Open with", command line)
// hands its arguments to the running app (launch.rs) and exits.
//
// Probe mode (Phase 0 spike): with SIGNAVIS_LITE_PROBE=<file> set, the
// window opens lite-probe.html, which checks the webview's capabilities,
// hands the JSON report to `probe_report`, and the app exits.
// ═══════════════════════════════════════════════════════════════════════

mod agile;
mod analysis;
mod export;
mod catalog;
mod data_cache;
mod drop_server;
mod receiver;
mod server_source;
mod online_sources;
mod embed_map;
mod hdbscan;
mod jobs;
mod embeddings;
mod geo_grid;
mod guano;
mod launch;
mod looks;
mod mcp;
mod menu;
mod project_fs;
mod updater;
mod webdav_source;
mod xc_audio;
mod xc_rank;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;

const PROBE_ENV: &str = "SIGNAVIS_LITE_PROBE";

/// Throw-away profile for screenshots and tests (scripts/lite-store-screenshots.mjs):
/// the default project and the webview's storage live in this folder instead of
/// the user's app data. The BirdNET/data cache stays shared.
const DATA_DIR_ENV: &str = "SIGNAVIS_LITE_DATA_DIR";

pub(crate) fn data_dir_override() -> Option<std::path::PathBuf> {
    std::env::var_os(DATA_DIR_ENV).filter(|v| !v.is_empty()).map(Into::into)
}

/// Runs before any page script: lets the frontend tell Lite apart from the
/// full desktop shell (see src/infrastructure/tauri/runtime.ts).
macro_rules! lite_marker {
    ($store:literal) => {
        concat!(
            "Object.defineProperty(window, '__SIGNAVIS_LITE__', { value: Object.freeze({ version: '",
            env!("CARGO_PKG_VERSION"),
            "', store: ",
            $store,
            " }), enumerable: false });"
        )
    };
}
#[cfg(not(feature = "store"))]
const LITE_MARKER_SCRIPT: &str = lite_marker!("false");
#[cfg(feature = "store")]
const LITE_MARKER_SCRIPT: &str = lite_marker!("true");

#[tauri::command]
fn probe_report(app: tauri::AppHandle, report: String) -> Result<(), String> {
    let path = std::env::var(PROBE_ENV).map_err(|_| "probe mode is off".to_string())?;
    std::fs::write(&path, report).map_err(|e| format!("write {path}: {e}"))?;
    println!("probe report written to {path}");
    app.exit(0);
    Ok(())
}

/// `signavis-lite --mcp`: stdio bridge to the running app for MCP clients (no window).
pub fn run_mcp_stdio() {
    mcp::stdio_bridge();
}

/// Show the main window, creating it if Lite runs without one (receiver in the background).
pub(crate) fn open_main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return Ok(());
    }
    let page = if std::env::var_os(PROBE_ENV).is_some() {
        "demo/lite-probe.html"
    } else {
        "demo/labeling-app.html"
    };
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(page.into()));
    if let Some(dir) = data_dir_override() {
        window = window.data_directory(dir.join("webview"));
    }
    window
        .title("SignaVis Lite")
        .initialization_script(LITE_MARKER_SCRIPT)
        // Keep HTML5 drag & drop: dropping audio files and dragging label rows
        // (Tauri's own handler would swallow both on Windows).
        .disable_drag_drop_handler()
        .inner_size(1400.0, 900.0)
        .min_inner_size(900.0, 600.0)
        .build()?;
    Ok(())
}

pub fn run() {
    let builder = tauri::Builder::default()
        // Must be the first plugin: a second instance exits before anything else starts.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // Lite may run without a window (receiver in the background): open one.
            let _ = open_main_window(app);
            let args = argv.into_iter().skip(1);
            launch::push(app, launch::parse_args(args, std::path::Path::new(&cwd)));
        }))
        .plugin(tauri_plugin_deep_link::init())
        // Size, position and maximized state of the window survive restarts.
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .register_asynchronous_uri_scheme_protocol(data_cache::SCHEME, data_cache::handle)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec![receiver::BACKGROUND_ARG])))
        .plugin(tauri_plugin_opener::init());
    // Store builds are updated by the Store (its policies forbid self-updating).
    #[cfg(not(feature = "store"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .invoke_handler(tauri::generate_handler![
            probe_report,
            project_fs::project_stat,
            project_fs::project_read,
            project_fs::project_write,
            project_fs::project_list_audio,
            project_fs::default_project_dir,
            project_fs::read_audio_file,
            project_fs::save_user_file,
            launch::take_launch_requests,
            menu::set_recent_items,
            menu::menu_action,
            menu::quit_cancelled,
            data_cache::prefetch_model,
            xc_audio::xc_download,
            geo_grid::geo_grid,
            geo_grid::geo_grid_ep,
            embeddings::embed_model_status,
            embeddings::embed_model_download,
            embeddings::embed_info,
            embeddings::embed_start,
            embeddings::embed_cancel,
            embeddings::embed_similar,
            xc_rank::xc_embed,
            xc_rank::xc_rank,
            xc_rank::xc_cached,
            embed_map::embed_map,
            embed_map::embed_clusters,
            embed_map::similar_tiles,
            agile::agile_scores,
            agile::agile_suspects,
            agile::agile_label_set_many,
            catalog::catalog_preview,
            catalog::catalog_suggest,
            catalog::catalog_import,
            catalog::catalog_birdnet_live_scan,
            catalog::catalog_birdnet_live_import,
            catalog::catalog_sources,
            webdav_source::birdnet_live_webdav_probe,
            webdav_source::birdnet_live_webdav_sync,
            webdav_source::birdnet_live_webdav_forget,
            drop_server::drop_server_status,
            drop_server::drop_server_start,
            drop_server::drop_server_stop,
            drop_server::drop_server_invite,
            drop_server::drop_server_revoke,
            drop_server::drop_server_import,
            receiver::receiver_settings,
            receiver::receiver_set_settings,
            online_sources::online_sources,
            online_sources::online_connect,
            online_sources::online_set_interval,
            online_sources::online_sync_now,
            online_sources::online_disconnect,
            server_source::server_projects,
            server_source::server_connect,
            server_source::server_login,
            server_source::server_admin,
            server_source::server_links,
            server_source::server_sync,
            server_source::server_share_labels,
            server_source::server_sync_cancel,
            server_source::server_disconnect,
            server_source::server_clear_audio,
            server_source::server_count,
            server_source::server_run_birdnet,
            server_source::server_jobs,
            server_source::server_job_cancel,
            server_source::server_job_errors,
            jobs::birdnet_model_status,
            jobs::birdnet_model_download,
            jobs::jobs_birdnet_start,
            jobs::jobs_list,
            jobs::jobs_errors,
            jobs::jobs_cancel,
            jobs::jobs_resume,
            jobs::runs_list,
            analysis::analysis_start,
            analysis::analysis_calls,
            analysis::analysis_activity,
            analysis::soundscape_rows,
            analysis::detect_preview,
            analysis::template_preview,
            export::export_preview,
            catalog::catalog_profiles,
            catalog::catalog_roots,
            catalog::catalog_exists,
            catalog::catalog_facets,
            catalog::catalog_list,
            catalog::catalog_heatmap,
            catalog::catalog_recording_path,
            catalog::catalog_clip,
            catalog::catalog_hash_start,
            catalog::catalog_hash_cancel,
            catalog::catalog_integrity,
            catalog::catalog_sites,
            catalog::catalog_set_site_clock,
            catalog::catalog_devices,
            catalog::catalog_clock_shifts,
            catalog::catalog_set_device_clocks,
            catalog::catalog_site_fields,
            catalog::catalog_save_site,
            catalog::catalog_moved_since,
            catalog::catalog_device_fields,
            catalog::catalog_save_device,
            catalog::catalog_delete_entity,
            catalog::catalog_merge,
            catalog::catalog_derive_deployments,
            catalog::catalog_deployments,
            catalog::catalog_set_deployment_notes,
            catalog::catalog_tags,
            catalog::catalog_meta_keys,
            catalog::catalog_bulk_edit,
            catalog::catalog_set_review,
            catalog::catalog_recording_detail,
            catalog::catalog_stats,
            catalog::catalog_import_track,
            catalog::catalog_match_track,
            catalog::catalog_tracks,
            catalog::catalog_track_line,
            catalog::catalog_track_profile,
            catalog::catalog_map_detections,
            catalog::catalog_track_detections,
            catalog::catalog_detection_grid,
            catalog::catalog_delete_track,
            catalog::catalog_map,
            catalog::catalog_thumbs,
            catalog::catalog_ids_for_paths,
            catalog::catalog_match_files,
            catalog::catalog_label_keys,
            catalog::catalog_import_run,
            catalog::catalog_delete_run,
            catalog::catalog_move_class,
            catalog::catalog_labels_put,
            catalog::catalog_labels_get,
            catalog::catalog_run_store,
            catalog::catalog_recording_runs,
            catalog::catalog_detection_reviews,
            catalog::review_runs,
            catalog::review_species,
            catalog::review_tiles,
            catalog::review_histogram,
            catalog::review_sample,
            catalog::review_open_ids,
            catalog::review_detections,
            catalog::review_tile_images,
            catalog::catalog_review_apply,
            catalog::catalog_labels_for_detections,
            catalog::catalog_thumbs_clear,
            catalog::catalog_datasets,
            catalog::catalog_create_dataset,
            catalog::catalog_update_dataset,
            catalog::catalog_delete_dataset,
            catalog::catalog_dataset_add,
            catalog::catalog_dataset_remove,
            catalog::catalog_duplicate_dataset,
            catalog::catalog_recording_datasets,
            catalog::catalog_dataset_remove_range,
            agile::agile_labels,
            agile::agile_class_add,
            agile::agile_class_remove,
            agile::agile_label_set,
            agile::agile_train,
            agile::agile_rank,
            agile::agile_classifier_info,
            agile::agile_export,
            mcp::mcp_status,
            mcp::mcp_set_enabled,
            mcp::mcp_set_tools,
            mcp::mcp_respond,
            updater::update_check,
            updater::update_install,
        ])
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()))
        .manage(launch::LaunchQueue::default())
        .manage(updater::PendingUpdate::default())
        .manage(embeddings::EmbedState::default())
        .manage(geo_grid::GeoState::default())
        .manage(catalog::CatalogState::default())
        .manage(jobs::JobsState::default())
        .manage(mcp::McpState::default())
        .manage(drop_server::DropState::default())
        .manage(online_sources::OnlineState::default())
        .setup(|app| {
            // Installers register signavis:// ; an AppImage, and a dev build on
            // Windows, have to do it themselves at run time.
            #[cfg(any(target_os = "linux", all(windows, debug_assertions)))]
            if let Err(e) = app.deep_link().register_all() {
                eprintln!("[launch] cannot register {}://: {e}", launch::SCHEME);
            }
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| launch::push_urls(&handle, &event.urls()));
            // Arguments of this (first) start: files to open, or a deep link on Windows/Linux.
            let cwd = std::env::current_dir().unwrap_or_default();
            let initial = launch::parse_args(std::env::args().skip(1), &cwd);
            app.state::<launch::LaunchQueue>().0.lock().unwrap().extend(initial);

            // macOS only: there the menu bar belongs to the system. On Linux and Windows it would be a
            // bright strip over the window; the page has the same entries (Project, settings, help) and keys.
            #[cfg(target_os = "macos")]
            app.set_menu(menu::build(app.handle())?)?;

            // Receiving was on: start it again. Started at login (--background): no window, tray only.
            let background = std::env::args().any(|a| a == receiver::BACKGROUND_ARG);
            let probe = std::env::var_os(PROBE_ENV).is_some();
            let stay_hidden = !probe && receiver::on_startup(app.handle(), background);
            if !probe {
                online_sources::spawn_worker(app.handle().clone());
                server_source::spawn_worker(app.handle().clone());
            }
            if !stay_hidden { open_main_window(app.handle())?; }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building SignaVis Lite");
    app.run(|_handle, _event| {
        // Last window closed while receiving in the background: keep running (tray), unless it was Quit.
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = &_event {
            if !menu::quitting() && receiver::keeps_app_alive(_handle) { api.prevent_exit(); }
        }
        // macOS hands files from Finder ("Open With") over as an event, not as arguments.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &_event {
            let _ = open_main_window(_handle);   // Lite may run without one
            launch::push_urls(_handle, urls);
        }
    });
}
