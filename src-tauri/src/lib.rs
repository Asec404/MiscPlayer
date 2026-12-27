//! MiscPlayer — local music player built with Tauri v2 and Rust.
//!
//! Module map:
//! - `config`       — persisted settings + shared `AppState`
//! - `models`       — JSON payload structs (`Track`, `ScanResult`, `OpenTargetResult`)
//! - `scanner`      — recursive folder scan, `lofty` tags and local cover lookup
//! - `metadata`     — online cover/album enrichment (Deezer) with disk cache
//! - `library_watch`— lightweight folder polling for automatic rescans
//! - `media`        — Windows SMTC (system media overlay) integration
//! - `history`      — listening history persisted to `history.json`
//! - `commands`     — `#[tauri::command]` handlers invoked from the frontend
//! - `shortcuts`    — global media keys via `tauri-plugin-global-shortcut`
//! - `tray`         — system tray icon + context menu
//! - `tray_popup`   — hover mini-player popup above the tray icon
//! - `main.rs`      — thin binary entry point

mod commands;
mod config;
mod history;
mod library_watch;
mod lyrics;
mod media;
mod metadata;
mod models;
mod scanner;
mod shortcuts;
mod tray;
mod tray_popup;

use config::{load_config, AppState};
use history::HistoryState;
use tauri::{Emitter, Manager};

pub fn run() {
    let argv: Vec<String> = std::env::args().collect();
    let launch_target = commands::extract_target_arg(&argv);
    // Registered by tauri-plugin-autostart: start silently in the tray.
    let launch_minimized = argv.iter().skip(1).any(|arg| arg == "--minimized");

    tauri::Builder::default()
        // The single-instance plugin must be registered before all other plugins.
        // A second launch focuses the existing window instead of starting again
        // and forwards an optional folder/file argument to the running instance.
        .plugin(tauri_plugin_single_instance::init(
            move |app, args, _cwd| {
                if let Some(target) = commands::extract_target_arg(&args) {
                    let _ = app.emit("open-target", target);
                }
                tray::show_window(app);
            },
        ))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(shortcuts::plugin())
        .invoke_handler(tauri::generate_handler![
            commands::get_saved_config,
            commands::save_config,
            commands::select_music_folder,
            commands::scan_folder,
            commands::set_compact_mode,
            commands::set_always_on_top,
            commands::hide_to_tray,
            commands::get_autostart,
            commands::set_autostart,
            commands::take_launch_target,
            commands::open_target,
            commands::delete_track,
            commands::reveal_track,
            commands::update_media_metadata,
            commands::update_media_playback,
            commands::quit_app,
            commands::update_tray_tooltip,
            commands::export_m3u,
            commands::get_app_version,
            commands::check_for_updates,
            commands::open_external_url,
            commands::open_data_folder,
            commands::get_explorer_integration,
            commands::set_explorer_integration,
            commands::get_history,
            commands::history_start,
            commands::history_finish,
            commands::clear_history,
            commands::get_lyrics,
            commands::update_track_tags,
            commands::preview_cover,
            tray_popup::get_tray_state,
            tray_popup::update_tray_state,
            tray_popup::tray_popup_action,
            tray_popup::tray_popup_set_hold,
            tray_popup::tray_popup_seek,
            tray_popup::tray_popup_set_volume,
        ])
        .setup(move |app| {
            let handle = app.handle();

            let app_data_dir = handle.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir)?;
            let config_path = app_data_dir.join("config.json");
            let config = load_config(&config_path);

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_always_on_top(config.always_on_top);
                if !config.compact {
                    commands::restore_window_bounds(&window, &config);
                }
            }

            let state = AppState::new(config_path, config);
            state.set_pending_open(launch_target);
            app.manage(state);

            let history_state = HistoryState::load(&app_data_dir);
            app.manage(history_state);

            let media_state = media::create(handle);
            app.manage(media_state);

            let popup_state = tray_popup::create(handle);
            app.manage(popup_state);
            tray_popup::spawn_watcher(handle.clone());

            shortcuts::register(handle);
            tray::create(handle)?;
            library_watch::spawn(handle);

            // The window starts hidden (`visible: false` in tauri.conf.json) so
            // autostart with `--minimized` never flashes on screen. A normal
            // launch shows it immediately after the tray and state are ready.
            if let Some(window) = app.get_webview_window("main") {
                if !launch_minimized {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running MiscPlayer");
}
