//! Tauri commands exposed to the frontend via `invoke(...)`.
//!
//! Command argument names are referenced by the JS layer in `src/js/api.js`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;

use crate::config::{AppConfig, AppState};
use crate::media::MediaState;
use crate::models::{OpenTargetResult, ScanResult, Track};
use crate::scanner;

/// Height of the mini player window (logical pixels). The width is resizable.
const COMPACT_HEIGHT: f64 = 124.0;
/// Smallest allowed mini player width (logical pixels).
const COMPACT_MIN_WIDTH: f64 = 360.0;
/// Largest allowed mini player width (logical pixels).
const COMPACT_MAX_WIDTH: f64 = 720.0;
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

/// Switch between the full window and the compact mini player.
///
/// The mini player has a fixed height (124 px) and a resizable width between
/// 360 and 720 logical pixels. The last width is persisted in `compactWidth`.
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
        let (min_width, max_width, target_width) = if let Some(monitor) = monitor.as_ref() {
            let scale = monitor.scale_factor().max(0.1);
            let available = (monitor.work_area().size.width as f64 / scale).max(1.0);
            let max_width = COMPACT_MAX_WIDTH.min(available).max(1.0);
            let min_width = COMPACT_MIN_WIDTH.min(max_width);
            let target_width = config.compact_width.clamp(min_width, max_width);
            (min_width, max_width, target_width)
        } else {
            let target_width = config
                .compact_width
                .clamp(COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH);
            (COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH, target_width)
        };

        // The mini player stays resizable so the user can drag its left/right
        // edges; min == max height locks the height while allowing width changes.
        window.set_resizable(true).map_err(|err| err.to_string())?;
        window
            .set_min_size(Some(LogicalSize::new(min_width, COMPACT_HEIGHT)))
            .map_err(|err| err.to_string())?;
        window
            .set_max_size(Some(LogicalSize::new(max_width, COMPACT_HEIGHT)))
            .map_err(|err| err.to_string())?;
        window
            .set_size(LogicalSize::new(target_width, COMPACT_HEIGHT))
            .map_err(|err| err.to_string())?;
        if let Some(monitor) = monitor {
            let scale = monitor.scale_factor().max(0.1);
            let width = (target_width * scale).round().max(1.0) as u32;
            let height = (COMPACT_HEIGHT * scale).round().max(1.0) as u32;
            clamp_window_to_monitor(&window, &monitor, width, height);
        }
        state.update(|cfg| {
            cfg.compact = true;
            cfg.compact_width = target_width;
        })
    } else {
        // Capture the mini player's current width before expanding the window.
        let compact_width = if config.compact {
            window.scale_factor().ok().and_then(|scale| {
                window.inner_size().ok().map(|size| {
                    (size.width as f64 / scale.max(0.1)).clamp(COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH)
                })
            })
        } else {
            None
        };

        // Remove the compact width/height lock before restoring the full window.
        window
            .set_max_size(None::<LogicalSize<f64>>)
            .map_err(|err| err.to_string())?;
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

        state.update(|cfg| {
            cfg.compact = false;
            if let Some(width) = compact_width {
                cfg.compact_width = width;
            }
        })
    }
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

/// Whether MiscPlayer is registered to launch at Windows sign-in.
#[tauri::command]
pub fn get_autostart(app: AppHandle) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|err| format!("Не удалось проверить автозапуск: {err}"))
}

/// Enable or disable launching MiscPlayer into the tray at Windows sign-in.
/// Returns the actual state reported by the OS afterwards.
#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|err| {
        if enabled {
            format!("Не удалось включить автозапуск: {err}")
        } else {
            format!("Не удалось выключить автозапуск: {err}")
        }
    })?;
    manager
        .is_enabled()
        .map_err(|err| format!("Не удалось проверить автозапуск: {err}"))
}

/// Take (and clear) a folder or audio file passed on the command line at
/// startup. The frontend calls this once during initialization.
#[tauri::command]
pub fn take_launch_target(state: State<'_, AppState>) -> Option<String> {
    state.take_pending_open()
}

/// Open a folder or an audio file passed via the command line (or a second
/// launch). A file selects its parent folder as the library and is returned as
/// `targetTrackId` so the frontend can start playing it.
#[tauri::command]
pub async fn open_target(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<OpenTargetResult, String> {
    let target = normalize_path(Path::new(&path));
    if !target.exists() {
        return Err(format!("Путь не найден: {path}"));
    }

    let (folder, target_track_id) = if target.is_dir() {
        (target.clone(), None)
    } else if target.is_file() {
        if !scanner::is_supported_audio(&target) {
            return Err(format!(
                "Неподдерживаемый формат файла: {}",
                target.display()
            ));
        }
        let parent = target
            .parent()
            .ok_or_else(|| "У выбранного файла нет папки".to_string())?
            .to_path_buf();
        (parent, Some(target.to_string_lossy().to_string()))
    } else {
        return Err(format!("Путь не является папкой или файлом: {path}"));
    };

    app.asset_protocol_scope()
        .allow_directory(&folder, true)
        .map_err(|err| {
            format!(
                "Не удалось открыть доступ к папке {}: {err}",
                folder.display()
            )
        })?;

    let folder_string = folder.to_string_lossy().to_string();
    let scan_path = folder.clone();
    let cache_dir = state.data_dir().to_path_buf();
    let track_order = state.snapshot().track_order;
    let (mut tracks, skipped) = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_folder(&scan_path, Some(&cache_dir))
    })
    .await
    .map_err(|err| format!("Сканирование было прервано: {err}"))??;
    apply_track_order(&mut tracks, &track_order);

    state.update(|cfg| cfg.music_folder = Some(folder_string.clone()))?;

    Ok(OpenTargetResult {
        folder: folder_string,
        tracks,
        skipped,
        target_track_id,
    })
}

/// Update the OS media overlay (SMTC) with the current track metadata.
#[tauri::command]
pub fn update_media_metadata(
    state: State<'_, MediaState>,
    title: String,
    artist: String,
    album: String,
    cover: Option<String>,
    duration: f64,
) -> Result<(), String> {
    state.set_metadata(&title, &artist, &album, cover.as_deref(), duration)
}

/// Update the OS media overlay (SMTC) playback status and position.
#[tauri::command]
pub fn update_media_playback(
    state: State<'_, MediaState>,
    status: String,
    position: f64,
) -> Result<(), String> {
    state.set_playback(&status, position)
}

/// Exit the process. Called by the frontend after it has flushed its config.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// Extract the first non-flag argument after the executable name.
/// Used for "Открыть с помощью" / `MiscPlayer.exe <folder-or-file>`.
pub(crate) fn extract_target_arg(args: &[String]) -> Option<String> {
    for arg in args.iter().skip(1) {
        let trimmed = arg.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        return Some(trimmed.to_string());
    }
    None
}

/// Canonicalise a path and strip the Windows `\\?\` verbatim prefix so track
/// ids match the paths produced by the scanner.
fn normalize_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let canonical = std::fs::canonicalize(&absolute).unwrap_or(absolute);
    #[cfg(target_os = "windows")]
    {
        let text = canonical.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    canonical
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

    #[test]
    fn extracts_first_non_flag_argument_after_exe() {
        let args = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(extract_target_arg(&args(&["miscplayer.exe"])), None);
        assert_eq!(
            extract_target_arg(&args(&["miscplayer.exe", "--minimized"])),
            None
        );
        assert_eq!(
            extract_target_arg(&args(&["miscplayer.exe", "--minimized", r"C:\Music"])),
            Some(r"C:\Music".to_string())
        );
        assert_eq!(
            extract_target_arg(&args(&["miscplayer.exe", r"C:\Music\song.mp3"])),
            Some(r"C:\Music\song.mp3".to_string())
        );
    }
}
