//! MiscPlayer — local music player built with Tauri v2 and Rust.
//!
//! Module map:
//! - `config`    — persisted settings + shared `AppState`
//! - `models`    — JSON payload structs (`Track`, `ScanResult`)
//! - `scanner`   — recursive folder scan and `lofty` tag/cover extraction
//! - `metadata`  — online cover/album enrichment (Deezer) with disk cache
//! - `commands`  — `#[tauri::command]` handlers invoked from the frontend
//! - `shortcuts` — global media keys via `tauri-plugin-global-shortcut`
//! - `tray`      — system tray icon + context menu
//! - `main.rs`   — thin binary entry point

mod commands;
mod config;
mod metadata;
mod models;
mod scanner;
mod shortcuts;
mod tray;

use config::{load_config, AppState};
use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        // The single-instance plugin must be registered before all other plugins.
        // A second launch focuses the existing window instead of starting again.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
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
            commands::quit_app,
        ])
        .setup(|app| {
            let handle = app.handle();

            let app_data_dir = handle.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir)?;
            let config_path = app_data_dir.join("config.json");
            let config = load_config(&config_path);

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_always_on_top(config.always_on_top);
            }

            app.manage(AppState::new(config_path, config));

            shortcuts::register(handle);
            tray::create(handle)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running MiscPlayer");
}
