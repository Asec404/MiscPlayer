//! Tauri commands exposed to the frontend via `invoke(...)`.
//!
//! Command argument names are referenced by the JS layer in `src/js/api.js`.

use std::collections::HashMap;
use std::path::PathBuf;

use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State};
use tauri_plugin_dialog::DialogExt;

use crate::config::{AppConfig, AppState};
use crate::models::{ScanResult, Track};
use crate::scanner;

/// Inner size of the mini player window (logical pixels).
const COMPACT_SIZE: (f64, f64) = (400.0, 124.0);
/// Restored size of the main window when no previous size was remembered.
const DEFAULT_WINDOW_SIZE: (f64, f64) = (1180.0, 760.0);
/// Minimum size of the normal (non-compact) window (logical pixels).
const MIN_WINDOW_SIZE: (f64, f64) = (820.0, 540.0);

fn current_or_primary_monitor(window: &tauri::WebviewWindow) -> Option<tauri::Monitor> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
}

/// Keep the window's top-left corner inside `monitor`'s work area so it never
/// ends up off-screen or straddling a neighbouring monitor after a size
/// change. `width`/`height` are the window's physical outer dimensions.
fn clamp_window_to_monitor(
    window: &tauri::WebviewWindow,
    monitor: &tauri::Monitor,
    width: u32,
    height: u32,
) {
    let work = monitor.work_area();
    let left = work.position.x;
    let top = work.position.y;
    let right = left.saturating_add(work.size.width as i32);
    let bottom = top.saturating_add(work.size.height as i32);
    let max_x = right.saturating_sub(width as i32).max(left);
    let max_y = bottom.saturating_sub(height as i32).max(top);
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let x = pos.x.clamp(left, max_x);
    let y = pos.y.clamp(top, max_y);
    if x != pos.x || y != pos.y {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

/// Reorder scanned tracks according to the user's saved `track_order`.
///
/// Tracks listed in `order` come first in that order; tracks that are not in
/// the list (new files, or a stale order from another folder) keep their
/// relative alphabetical order and are appended at the end. `sort_by_key` is
/// stable, so the scanner's artist/title sort is preserved for those.
fn apply_track_order(tracks: &mut [Track], order: &[String]) {
    if order.is_empty() {
        return;
    }
    let mut positions: HashMap<&str, usize> = HashMap::with_capacity(order.len());
    for (index, id) in order.iter().enumerate() {
        positions.entry(id.as_str()).or_insert(index);
    }
    tracks.sort_by_key(|track| {
        positions
            .get(track.id.as_str())
            .copied()
            .unwrap_or(usize::MAX)
    });
}

/// Return the persisted config (already sanitised on load).
#[tauri::command]
pub fn get_saved_config(state: State<'_, AppState>) -> AppConfig {
    state.snapshot()
}

/// Persist a full config object sent by the frontend.
#[tauri::command]
pub fn save_config(state: State<'_, AppState>, config: AppConfig) -> Result<AppConfig, String> {
    state.replace(config)
}

/// Scan an arbitrary folder (also used for "Обновить" and startup restore).
///
/// Grants the webview's asset protocol read access to the folder before
/// returning, so `convertFileSrc(track.path)` can stream the audio files.
#[tauri::command]
pub async fn scan_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<ScanResult, String> {
    let folder = PathBuf::from(&path);
    if !folder.is_dir() {
        return Err(format!("Папка не найдена: {path}"));
    }
    app.asset_protocol_scope()
        .allow_directory(&folder, true)
        .map_err(|err| format!("Не удалось открыть доступ к папке {path}: {err}"))?;

    let scan_path = folder.clone();
    let cache_dir = state.data_dir().to_path_buf();
    let track_order = state.snapshot().track_order;
    let (mut tracks, skipped) = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_folder(&scan_path, Some(&cache_dir))
    })
    .await
    .map_err(|err| format!("Сканирование было прервано: {err}"))??;
    apply_track_order(&mut tracks, &track_order);

    Ok(ScanResult {
        folder: path,
        tracks,
        skipped,
    })
}

/// Open the native folder picker, scan the chosen folder and remember it.
///
/// Returns `Ok(None)` when the user cancels the dialog.
#[tauri::command]
pub async fn select_music_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<ScanResult>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Выберите папку с музыкой")
        .pick_folder(move |folder| {
            let _ = tx.send(folder);
        });

    let picked = rx
        .await
        .map_err(|err| format!("Диалог выбора папки был закрыт: {err}"))?;
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let folder = file_path
        .as_path()
        .map(|path| path.to_path_buf())
        .ok_or_else(|| "Выбранный путь не является локальной папкой".to_string())?;
    let folder_string = folder.to_string_lossy().to_string();

    app.asset_protocol_scope()
        .allow_directory(&folder, true)
        .map_err(|err| format!("Не удалось открыть доступ к папке {folder_string}: {err}"))?;

    let scan_path = folder.clone();
    let cache_dir = state.data_dir().to_path_buf();
    let track_order = state.snapshot().track_order;
    let (mut tracks, skipped) = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_folder(&scan_path, Some(&cache_dir))
    })
    .await
    .map_err(|err| format!("Сканирование было прервано: {err}"))??;
    apply_track_order(&mut tracks, &track_order);

    state.update(|config| {
        config.music_folder = Some(folder_string.clone());
    })?;

    Ok(Some(ScanResult {
        folder: folder_string,
        tracks,
        skipped,
    }))
}

/// Switch between the full window and the 400x124 compact mini player.
#[tauri::command]
pub fn set_compact_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<AppConfig, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Главное окно не найдено".to_string())?;
    let config = state.snapshot();

    if enabled {
        if !config.compact {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            }
            let scale = window.scale_factor().map_err(|err| err.to_string())?;
            if let Ok(size) = window.inner_size() {
                let logical = size.to_logical::<f64>(scale);
                let mut saved = state
                    .main_window_size
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *saved = Some((logical.width, logical.height));
            }
        }
        // Remember the monitor the mini player is placed on: when the window is
        // expanded again it must stay on that monitor and fit its work area.
        let monitor = current_or_primary_monitor(&window);
        window
            .set_min_size(Some(LogicalSize::new(COMPACT_SIZE.0, COMPACT_SIZE.1)))
            .map_err(|err| err.to_string())?;
        window
            .set_size(LogicalSize::new(COMPACT_SIZE.0, COMPACT_SIZE.1))
            .map_err(|err| err.to_string())?;
        window.set_resizable(false).map_err(|err| err.to_string())?;
        if let Some(monitor) = monitor {
            let scale = monitor.scale_factor().max(0.1);
            let width = (COMPACT_SIZE.0 * scale).round().max(1.0) as u32;
            let height = (COMPACT_SIZE.1 * scale).round().max(1.0) as u32;
            clamp_window_to_monitor(&window, &monitor, width, height);
        }
    } else {
        window.set_resizable(true).map_err(|err| err.to_string())?;
        let saved = *state
            .main_window_size
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (logical_width, logical_height) = saved.unwrap_or(DEFAULT_WINDOW_SIZE);
        let logical_width = logical_width.max(MIN_WINDOW_SIZE.0);
        let logical_height = logical_height.max(MIN_WINDOW_SIZE.1);

        // Capture the current monitor *before* resizing: a mini player parked
        // at the right edge of a monitor would otherwise grow across the border
        // and be treated as belonging to the neighbouring monitor.
        let monitor = current_or_primary_monitor(&window);
        if let Some(monitor) = monitor {
            let work = monitor.work_area();
            let scale = monitor.scale_factor().max(0.1);
            let work_width = work.size.width.max(1);
            let work_height = work.size.height.max(1);
            // The minimum size must never exceed the monitor's usable area.
            let min_logical_width = MIN_WINDOW_SIZE.0.min(work_width as f64 / scale);
            let min_logical_height = MIN_WINDOW_SIZE.1.min(work_height as f64 / scale);
            window
                .set_min_size(Some(LogicalSize::new(
                    min_logical_width,
                    min_logical_height,
                )))
                .map_err(|err| err.to_string())?;
            let width = ((logical_width * scale).round() as u32).clamp(1, work_width);
            let height = ((logical_height * scale).round() as u32).clamp(1, work_height);
            window
                .set_size(PhysicalSize::new(width, height))
                .map_err(|err| err.to_string())?;
            clamp_window_to_monitor(&window, &monitor, width, height);
        } else {
            window
                .set_min_size(Some(LogicalSize::new(MIN_WINDOW_SIZE.0, MIN_WINDOW_SIZE.1)))
                .map_err(|err| err.to_string())?;
            window
                .set_size(LogicalSize::new(logical_width, logical_height))
                .map_err(|err| err.to_string())?;
        }
    }

    state.update(|cfg| cfg.compact = enabled)
}

/// Toggle "always on top" for the main window and persist it.
#[tauri::command]
pub fn set_always_on_top(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<AppConfig, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Главное окно не найдено".to_string())?;
    window
        .set_always_on_top(enabled)
        .map_err(|err| err.to_string())?;
    state.update(|cfg| cfg.always_on_top = enabled)
}

/// Hide the main window into the system tray.
#[tauri::command]
pub fn hide_to_tray(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Главное окно не найдено".to_string())?;
    window.hide().map_err(|err| err.to_string())
}

/// Exit the process. Called by the frontend after it has flushed its config.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: &str) -> Track {
        Track {
            id: id.to_string(),
            path: id.to_string(),
            file_name: id.to_string(),
            title: id.to_string(),
            artist: String::new(),
            album: String::new(),
            duration: 0.0,
            cover: None,
        }
    }

    #[test]
    fn track_order_is_applied_and_new_tracks_are_appended() {
        let mut tracks = vec![track("a"), track("b"), track("c"), track("d")];
        let order = vec!["c".to_string(), "missing".to_string(), "a".to_string()];
        apply_track_order(&mut tracks, &order);
        let ids: Vec<&str> = tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["c", "a", "b", "d"]);
    }

    #[test]
    fn empty_order_keeps_alphabetical_order() {
        let mut tracks = vec![track("a"), track("b")];
        apply_track_order(&mut tracks, &[]);
        let ids: Vec<&str> = tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b"]);
    }
}
