//! Tauri commands exposed to the frontend via `invoke(...)`.
//!
//! Command argument names are referenced by the JS layer in `src/js/api.js`.

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use crate::config::{AppConfig, AppState};
use crate::history::{HistoryEntry, HistoryState};
use crate::lyrics::{self, LyricsResult};
use crate::media::MediaState;
use crate::metadata;
use crate::models::{OpenTargetResult, ScanResult, Track};
use crate::scanner;

/// Height of the mini player window (logical pixels). The width is resizable.
const COMPACT_HEIGHT: f64 = 124.0;
/// Smallest allowed mini player width (logical pixels).
const COMPACT_MIN_WIDTH: f64 = 360.0;
/// Largest allowed mini player width (logical pixels).
const COMPACT_MAX_WIDTH: f64 = 720.0;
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

/// Restore the saved normal-window size and position during startup.
///
/// The saved size is in logical pixels and the position is the physical
/// top-left corner of the outer window. The position is clamped into the work
/// area of the monitor it belongs to (or the first monitor), so a window that
/// was saved on a disconnected monitor still opens on screen.
pub(crate) fn restore_window_bounds(window: &tauri::WebviewWindow, config: &AppConfig) {
    let monitors = window.available_monitors().unwrap_or_default();
    let target = config.window_x.zip(config.window_y).and_then(|(x, y)| {
        monitors
            .iter()
            .find(|monitor| {
                let work = monitor.work_area();
                let right = work.position.x.saturating_add(work.size.width as i32);
                let bottom = work.position.y.saturating_add(work.size.height as i32);
                x >= work.position.x && x < right && y >= work.position.y && y < bottom
            })
            .or_else(|| monitors.first())
    });
    let target = target.or_else(|| monitors.first());
    if let Some(monitor) = target {
        let scale = monitor.scale_factor().max(0.1);
        let work = monitor.work_area();
        let width =
            ((config.window_width as f64 * scale).round() as u32).clamp(1, work.size.width.max(1));
        let height = ((config.window_height as f64 * scale).round() as u32)
            .clamp(1, work.size.height.max(1));
        if let (Some(x), Some(y)) = (config.window_x, config.window_y) {
            let left = work.position.x;
            let top = work.position.y;
            let right = left.saturating_add(work.size.width as i32);
            let bottom = top.saturating_add(work.size.height as i32);
            let max_x = right.saturating_sub(width as i32).max(left);
            let max_y = bottom.saturating_sub(height as i32).max(top);
            let _ = window.set_position(PhysicalPosition::new(
                x.clamp(left, max_x),
                y.clamp(top, max_y),
            ));
        }
        let _ = window.set_size(PhysicalSize::new(width, height));
    } else {
        let _ = window.set_size(LogicalSize::new(
            config.window_width as f64,
            config.window_height as f64,
        ));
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
        let (logical_width, logical_height) =
            saved.unwrap_or((config.window_width as f64, config.window_height as f64));
        let logical_width = logical_width.max(MIN_WINDOW_SIZE.0);
        let logical_height = logical_height.max(MIN_WINDOW_SIZE.1);

        // Capture the current monitor *before* resizing: a mini player parked
        // at the right edge of a monitor would otherwise grow across the border
        // and be treated as belonging to the neighbouring monitor.
        let monitor = current_or_primary_monitor(&window);
        if let Some(monitor) = monitor {
            let work = monitor.work_area();
            let scale = monitor.scale_factor().max(0.1);
            let left = work.position.x;
            let top = work.position.y;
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
            if saved.is_none() {
                if let (Some(x), Some(y)) = (config.window_x, config.window_y) {
                    let right = left.saturating_add(work_width as i32);
                    let bottom = top.saturating_add(work_height as i32);
                    let max_x = right.saturating_sub(width as i32).max(left);
                    let max_y = bottom.saturating_sub(height as i32).max(top);
                    let _ = window.set_position(PhysicalPosition::new(
                        x.clamp(left, max_x),
                        y.clamp(top, max_y),
                    ));
                }
            }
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

/// Move a track file to the OS Recycle Bin (Windows Recycle Bin).
///
/// The frontend releases the `<audio>` source before calling this when the
/// track is currently loaded, so the file is not locked by the media engine.
#[tauri::command]
pub async fn delete_track(path: String) -> Result<(), String> {
    let target = normalize_path(Path::new(&path));
    if !target.is_file() {
        return Err(format!("Файл не найден: {path}"));
    }
    if !scanner::is_supported_audio(&target) {
        return Err(format!(
            "Неподдерживаемый формат файла: {}",
            target.display()
        ));
    }
    tauri::async_runtime::spawn_blocking(move || trash::delete(&target))
        .await
        .map_err(|err| format!("Удаление было прервано: {err}"))?
        .map_err(|err| format!("Не удалось переместить файл в корзину: {err}"))
}

/// Show a track file in Windows Explorer with the file selected.
#[tauri::command]
pub fn reveal_track(path: String) -> Result<(), String> {
    let target = normalize_path(Path::new(&path));
    if !target.exists() {
        return Err(format!("Файл не найден: {path}"));
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", target.display()))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("Не удалось открыть проводник: {err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = target;
        Err("Проводник доступен только в Windows".to_string())
    }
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

/* --------------------------------------------------------------------------
Tray tooltip
-------------------------------------------------------------------------- */

/// Update the tray icon tooltip with the current track ("MiscPlayer — …").
/// `None` (or an empty string) resets it to the plain application name.
#[tauri::command]
pub fn update_tray_tooltip(app: AppHandle, text: Option<String>) -> Result<(), String> {
    let Some(tray) = app.tray_by_id("miscplayer-tray") else {
        return Ok(());
    };
    let tooltip = match text.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => format!("MiscPlayer — {value}"),
        _ => "MiscPlayer".to_string(),
    };
    // Windows truncates tray tooltips at 127 characters (including the NUL).
    let limited: String = tooltip.chars().take(120).collect();
    tray.set_tooltip(Some(limited))
        .map_err(|err| format!("Не удалось обновить подсказку трея: {err}"))
}

/* --------------------------------------------------------------------------
M3U playlist export
-------------------------------------------------------------------------- */

/// One track written to an M3U playlist by `export_m3u`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct M3uTrack {
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub duration: f64,
}

fn single_line(value: &str) -> String {
    value.replace(['\r', '\n'], " ").trim().to_string()
}

/// Write the given tracks as an extended M3U8 playlist (UTF-8 with BOM).
#[tauri::command]
pub fn export_m3u(path: String, tracks: Vec<M3uTrack>) -> Result<(), String> {
    let mut target = PathBuf::from(path.trim());
    if target.as_os_str().is_empty() {
        return Err("Не указан путь для сохранения плейлиста".to_string());
    }
    if target.extension().is_none() {
        target.set_extension("m3u8");
    }
    let mut content = String::from("\u{feff}#EXTM3U\n");
    for track in &tracks {
        let title = single_line(&track.title);
        let artist = single_line(&track.artist);
        let label = match (artist.is_empty(), title.is_empty()) {
            (false, false) => format!("{artist} - {title}"),
            (true, false) => title,
            (false, true) => artist,
            (true, true) => single_line(&track.path),
        };
        let seconds = if track.duration.is_finite() && track.duration > 0.0 {
            track.duration.round() as i64
        } else {
            -1
        };
        content.push_str(&format!("#EXTINF:{seconds},{label}\n{}\n", track.path));
    }
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("Не удалось создать папку для плейлиста: {err}"))?;
        }
    }
    let mut file = std::fs::File::create(&target)
        .map_err(|err| format!("Не удалось создать файл {}: {err}", target.display()))?;
    file.write_all(content.as_bytes())
        .map_err(|err| format!("Не удалось записать плейлист {}: {err}", target.display()))
}

/* --------------------------------------------------------------------------
Application info, updates, data folder, Explorer integration
-------------------------------------------------------------------------- */

const RELEASES_API_URL: &str = "https://api.github.com/repos/Asec404/MiscPlayer/releases/latest";

/// Result of the "Проверить обновления" check.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub url: String,
    pub has_update: bool,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    html_url: String,
}

fn version_parts(version: &str) -> Vec<u64> {
    version
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect()
}

/// Compare two dotted version strings (`0.2.1` > `0.2.0`).
fn is_newer_version(latest: &str, current: &str) -> bool {
    let latest = version_parts(latest);
    let current = version_parts(current);
    let len = latest.len().max(current.len());
    for index in 0..len {
        let a = latest.get(index).copied().unwrap_or(0);
        let b = current.get(index).copied().unwrap_or(0);
        if a != b {
            return a > b;
        }
    }
    false
}

/// Current application version (from `Cargo.toml` / `tauri.conf.json`).
#[tauri::command]
pub fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Ask GitHub for the latest published release and compare it with the
/// running version. Never downloads or installs anything by itself.
#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateInfo, String> {
    let current_version = app.package_info().version.to_string();
    let agent = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_global(Some(Duration::from_secs(8)))
        .timeout_connect(Some(Duration::from_secs(4)))
        .build()
        .new_agent();
    let release: GithubRelease = tauri::async_runtime::spawn_blocking(move || {
        let mut response = agent
            .get(RELEASES_API_URL)
            .header("User-Agent", "MiscPlayer")
            .header("Accept", "application/vnd.github+json")
            .call()
            .map_err(|err| format!("Не удалось проверить обновления: {err}"))?;
        let body = response
            .body_mut()
            .read_to_string()
            .map_err(|err| format!("Не удалось прочитать ответ GitHub: {err}"))?;
        serde_json::from_str::<GithubRelease>(&body)
            .map_err(|err| format!("Некорректный ответ GitHub: {err}"))
    })
    .await
    .map_err(|err| format!("Проверка обновлений была прервана: {err}"))??;

    let latest_version = release
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    if latest_version.is_empty() {
        return Err("На GitHub пока нет опубликованных релизов".to_string());
    }
    let url = if release.html_url.trim().is_empty() {
        "https://github.com/Asec404/MiscPlayer/releases".to_string()
    } else {
        release.html_url.trim().to_string()
    };
    let has_update = is_newer_version(&latest_version, &current_version);
    Ok(UpdateInfo {
        current_version,
        latest_version,
        url,
        has_update,
    })
}

/// Open an http(s) URL in the user's default browser.
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Можно открыть только http(s)-ссылку".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("Не удалось открыть ссылку: {err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = trimmed;
        Err("Открытие ссылки поддерживается только в Windows".to_string())
    }
}

/// Show the application data folder (config, caches, listening history) in
/// Windows Explorer.
#[tauri::command]
pub fn open_data_folder(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.data_dir().to_path_buf();
    std::fs::create_dir_all(&dir)
        .map_err(|err| format!("Не удалось создать папку данных: {err}"))?;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = &app;
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("Не удалось открыть папку данных: {err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = &app;
        Err("Проводник доступен только в Windows".to_string())
    }
}

/// Registry classes that receive the "Открыть в MiscPlayer" context-menu verb.
#[cfg(target_os = "windows")]
const EXPLORER_VERB_CLASSES: [(&str, &str); 7] = [
    (r"Directory\shell", "%V"),
    (r"Directory\Background\shell", "%V"),
    (r"SystemFileAssociations\.mp3\shell", "%1"),
    (r"SystemFileAssociations\.flac\shell", "%1"),
    (r"SystemFileAssociations\.ogg\shell", "%1"),
    (r"SystemFileAssociations\.wav\shell", "%1"),
    (r"SystemFileAssociations\.m4a\shell", "%1"),
];

#[cfg(target_os = "windows")]
const EXPLORER_VERB_KEY: &str = "MiscPlayer";

#[cfg(target_os = "windows")]
fn explorer_exe_string() -> String {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|_| "MiscPlayer.exe".to_string())
}

/// Whether the Explorer context-menu entries are currently registered.
#[tauri::command]
pub fn get_explorer_integration() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let classes = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Classes")
            .map_err(|err| format!("Не удалось прочитать реестр: {err}"))?;
        let command_path = format!(r"Directory\shell\{EXPLORER_VERB_KEY}\command");
        Ok(classes.open_subkey(command_path).is_ok())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(false)
    }
}

/// Add or remove the "Открыть в MiscPlayer" item in the Explorer context menu
/// for folders and supported audio files (per-user HKCU keys, no admin rights).
#[tauri::command]
pub fn set_explorer_integration(enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
        use winreg::RegKey;
        let classes = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(r"Software\Classes", KEY_READ | KEY_WRITE)
            .map_err(|err| format!("Не удалось открыть реестр: {err}"))?;
        let exe = explorer_exe_string();
        if enabled {
            for (base, placeholder) in EXPLORER_VERB_CLASSES {
                let verb_path = format!(r"{base}\{EXPLORER_VERB_KEY}");
                let (verb, _) = classes
                    .create_subkey(&verb_path)
                    .map_err(|err| format!("Не удалось записать пункт меню Проводника: {err}"))?;
                verb.set_value("", &"Открыть в MiscPlayer")
                    .map_err(|err| format!("Не удалось записать пункт меню Проводника: {err}"))?;
                verb.set_value("Icon", &format!("\"{exe}\",0"))
                    .map_err(|err| format!("Не удалось записать значок пункта меню: {err}"))?;
                let (command, _) = verb
                    .create_subkey("command")
                    .map_err(|err| format!("Не удалось записать команду пункта меню: {err}"))?;
                command
                    .set_value("", &format!("\"{exe}\" \"{placeholder}\""))
                    .map_err(|err| format!("Не удалось записать команду пункта меню: {err}"))?;
            }
        } else {
            for (base, _) in EXPLORER_VERB_CLASSES {
                let verb_path = format!(r"{base}\{EXPLORER_VERB_KEY}");
                match classes.delete_subkey_all(&verb_path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        return Err(format!("Не удалось удалить пункт меню Проводника: {err}"))
                    }
                }
            }
        }
        get_explorer_integration()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Err("Интеграция с Проводником поддерживается только в Windows".to_string())
    }
}

/* --------------------------------------------------------------------------
Listening history
-------------------------------------------------------------------------- */

/// All recorded listening sessions (oldest first).
#[tauri::command]
pub fn get_history(state: State<'_, HistoryState>) -> Vec<HistoryEntry> {
    state.snapshot()
}

/// Start a new playback session and return the created entry.
#[tauri::command]
pub fn history_start(
    state: State<'_, HistoryState>,
    track_id: String,
    title: String,
    artist: String,
    album: String,
    duration: f64,
) -> Result<HistoryEntry, String> {
    state.start(track_id, title, artist, album, duration)
}

/// Update/finalise a playback session. Sessions shorter than 2 seconds that
/// were not played to the end are discarded.
#[tauri::command]
pub fn history_finish(
    state: State<'_, HistoryState>,
    id: u64,
    listened: f64,
    completed: bool,
) -> Result<(), String> {
    state.finish(id, listened, completed)
}

/// Remove every recorded session.
#[tauri::command]
pub fn clear_history(state: State<'_, HistoryState>) -> Result<(), String> {
    state.clear()
}

/// Look up synced/plain lyrics for a track.
///
/// Resolution order: `.lrc` next to the audio file, disk cache, LRCLIB API.
/// `force = true` ("Повторить поиск") skips the cache and asks LRCLIB again.
#[tauri::command]
pub async fn get_lyrics(
    state: State<'_, AppState>,
    track_id: String,
    title: String,
    artist: String,
    album: String,
    duration: f64,
    force: Option<bool>,
) -> Result<LyricsResult, String> {
    let cache_dir = state.data_dir().to_path_buf();
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        lyrics::find_lyrics(
            Path::new(&track_id),
            &title,
            &artist,
            &album,
            duration,
            &cache_dir,
            force,
        )
    })
    .await
    .map_err(|err| format!("Не удалось получить текст песни: {err}"))?
}

/// Update the embedded tags (title, artist, album) and, optionally, replace
/// the front cover of an audio file. Returns the re-read track.
#[tauri::command]
pub async fn update_track_tags(
    state: State<'_, AppState>,
    path: String,
    title: String,
    artist: String,
    album: String,
    cover_path: Option<String>,
) -> Result<Track, String> {
    let cache_dir = state.data_dir().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let audio_path = PathBuf::from(&path);
        if !audio_path.is_file() {
            return Err(format!("Файл не найден: {path}"));
        }
        if !scanner::is_supported_audio(&audio_path) {
            return Err("Этот формат файла не поддерживается".to_string());
        }
        let title = title.trim().to_string();
        if title.is_empty() {
            return Err("Название не может быть пустым".to_string());
        }
        let artist = artist.trim().to_string();
        let album = album.trim().to_string();

        let mut cover: Option<(Vec<u8>, &'static str)> = None;
        let mut manual_cover = false;
        if let Some(cover_path) = cover_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let cover_file = PathBuf::from(cover_path);
            if !cover_file.is_file() {
                return Err(format!("Файл обложки не найден: {cover_path}"));
            }
            let extension = cover_file
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.to_ascii_lowercase())
                .unwrap_or_default();
            if !matches!(extension.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                return Err("Поддерживаются обложки JPG, PNG и WebP".to_string());
            }
            let raw = std::fs::read(&cover_file)
                .map_err(|err| format!("Не удалось прочитать обложку: {err}"))?;
            cover = Some(prepare_cover(raw)?);
            manual_cover = true;
        }

        scanner::write_tags(&audio_path, &title, &artist, &album, cover)?;

        if manual_cover || !album.is_empty() {
            metadata::invalidate_cached_track(&cache_dir, &audio_path.to_string_lossy());
        }

        scanner::read_track_file(&audio_path)
    })
    .await
    .map_err(|err| format!("Не удалось сохранить теги: {err}"))?
}

/// Validate an album cover image and bring it within `MAX_COVER_BYTES`.
///
/// JPEG/PNG files that already fit are embedded as-is. WebP images (not
/// universally supported by audio tag containers) and oversized images are
/// decoded and re-encoded as JPEG, shrinking dimensions when needed.
fn prepare_cover(raw: Vec<u8>) -> Result<(Vec<u8>, &'static str), String> {
    let mime = scanner::image_mime(&raw)
        .ok_or_else(|| "Файл не является изображением JPG, PNG или WebP".to_string())?;
    match mime {
        "image/jpeg" | "image/png" if raw.len() <= scanner::MAX_COVER_BYTES => {
            let mime = if mime == "image/png" {
                "image/png"
            } else {
                "image/jpeg"
            };
            return Ok((raw, mime));
        }
        "image/jpeg" | "image/png" | "image/webp" => {}
        _ => return Err("Поддерживаются обложки JPG, PNG и WebP".to_string()),
    }

    let mut current = image::load_from_memory(&raw)
        .map_err(|_| "Не удалось прочитать изображение обложки".to_string())?;
    let mut quality: u8 = 90;
    for _ in 0..8 {
        let mut cursor = std::io::Cursor::new(Vec::new());
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, quality);
        current
            .write_with_encoder(encoder)
            .map_err(|err| format!("Не удалось сжать обложку: {err}"))?;
        let encoded = cursor.into_inner();
        if encoded.len() <= scanner::MAX_COVER_BYTES {
            return Ok((encoded, "image/jpeg"));
        }
        if quality > 70 {
            quality -= 15;
        } else {
            let width = ((current.width() as f64) * 0.75).round().max(1.0) as u32;
            let height = ((current.height() as f64) * 0.75).round().max(1.0) as u32;
            if width <= 64 && height <= 64 {
                break;
            }
            current = current.resize(width, height, image::imageops::FilterType::Lanczos3);
        }
    }
    Err("Не удалось уменьшить обложку до 4 МБ".to_string())
}

/// Maximum image size accepted for the tag-editor cover preview.
const MAX_PREVIEW_BYTES: u64 = 24 * 1024 * 1024;

/// Read a user-picked image as a data URI for the tag-editor preview.
///
/// The asset protocol only covers a few static folders, while the native file
/// dialog may return a path anywhere on disk, so the preview is read directly.
#[tauri::command]
pub async fn preview_cover(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = PathBuf::from(path.trim());
        if !file.is_file() {
            return Err("Файл обложки не найден".to_string());
        }
        let meta = std::fs::metadata(&file)
            .map_err(|err| format!("Не удалось прочитать обложку: {err}"))?;
        if meta.len() > MAX_PREVIEW_BYTES {
            return Err("Файл обложки слишком большой".to_string());
        }
        let raw =
            std::fs::read(&file).map_err(|err| format!("Не удалось прочитать обложку: {err}"))?;
        let mime = scanner::image_mime(&raw)
            .ok_or_else(|| "Файл не является изображением JPG, PNG или WebP".to_string())?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
        Ok(format!("data:{mime};base64,{encoded}"))
    })
    .await
    .map_err(|err| format!("Не удалось прочитать обложку: {err}"))?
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
            replay_gain: None,
            replay_peak: None,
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
    fn compares_versions_for_update_check() {
        assert!(is_newer_version("0.2.1", "0.2.0"));
        assert!(is_newer_version("0.10.0", "0.9.9"));
        assert!(is_newer_version("1.0", "0.9.9"));
        assert!(!is_newer_version("0.2.0", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "0.2.1"));
        assert_eq!(version_parts("v0.2.1"), vec![0, 2, 1]);
    }

    #[test]
    fn prepare_cover_passes_small_png_and_converts_webp() {
        let image = image::DynamicImage::ImageRgba8(image::RgbaImage::from_fn(32, 32, |x, y| {
            image::Rgba([(x * 8) as u8, (y * 8) as u8, 120, 255])
        }));

        let mut png = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut png, image::ImageFormat::Png)
            .expect("encode png");
        let png = png.into_inner();
        let (out, mime) = prepare_cover(png.clone()).expect("png cover");
        assert_eq!(mime, "image/png");
        assert_eq!(out, png);

        let mut webp = std::io::Cursor::new(Vec::new());
        let encoder = image::codecs::webp::WebPEncoder::new_lossless(&mut webp);
        image.write_with_encoder(encoder).expect("encode webp");
        let webp = webp.into_inner();
        assert_eq!(scanner::image_mime(&webp), Some("image/webp"));
        let (out, mime) = prepare_cover(webp).expect("webp cover");
        assert_eq!(mime, "image/jpeg");
        assert!(out.starts_with(&[0xFF, 0xD8, 0xFF]));
        assert!(out.len() <= scanner::MAX_COVER_BYTES);
        assert!(image::load_from_memory(&out).is_ok());

        let err = prepare_cover(b"not an image".to_vec()).unwrap_err();
        assert!(err.contains("JPG"));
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
