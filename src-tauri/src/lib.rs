//! MiscPlayer — local music player built with Tauri v2 and Rust.
//!
//! Module map:
//! - `config`       — persisted settings + shared `AppState`
//! - `models`       — JSON payload structs (`Track`, `ScanResult`, `OpenTargetResult`)
//! - `scanner`      — recursive folder scan, `lofty` tags and local cover lookup
//! - `metadata`     — online cover/album enrichment (Deezer) with disk cache
//! - `library_watch`— lightweight folder polling for automatic rescans
//! - `media`        — Windows SMTC (system media overlay) integration
//! - `commands`     — `#[tauri::command]` handlers invoked from the frontend
//! - `shortcuts`    — global media keys via `tauri-plugin-global-shortcut`
//! - `tray`         — system tray icon + context menu
//! - `main.rs`      — thin binary entry point

mod commands;
mod config;
mod library_watch;
mod media;
mod metadata;
mod models;
mod scanner;
mod shortcuts;
mod tray;

use config::{load_config, AppState};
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
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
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
            commands::update_media_metadata,
            commands::update_media_playback,
            commands::quit_app,
        ])
        .setup(move |app| {
            let handle = app.handle();

            let app_data_dir = handle.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir)?;
            let config_path = app_data_dir.join("config.json");
            let config = load_config(&config_path);

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_always_on_top(config.always_on_top);
            }

            let state = AppState::new(config_path, config);
            state.set_pending_open(launch_target);
            app.manage(state);

            let media_state = media::create(handle);
            app.manage(media_state);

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
