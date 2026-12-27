//! Windows System Media Transport Controls (SMTC) integration via `souvlaki`.
//!
//! The OS media overlay (Win + G / lock screen / Bluetooth headphones) shows
//! the current title, artist, album, cover and timeline, and its play/pause,
//! next/previous and seek buttons are forwarded to the frontend through the
//! existing `player-action` event plus `media-seek` / `media-seek-by`.
//!
//! Initialization is best-effort: if SMTC is unavailable (for example on a
//! stripped-down Windows build) the player keeps working normally.

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig,
    SeekDirection,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::config::AppState;

/// Managed state holding the SMTC controls (when initialization succeeded).
pub struct MediaState {
    controls: Mutex<Option<MediaControls>>,
    data_dir: PathBuf,
    /// Cover file currently referenced by SMTC (removed when it is replaced).
    cover_path: Mutex<Option<PathBuf>>,
}

/// Create the SMTC controls for the main window and attach the event handler.
/// Never fails: initialization errors are logged and leave the state empty.
pub fn create(app: &AppHandle) -> MediaState {
    let data_dir = app.state::<AppState>().data_dir().to_path_buf();
    let state = MediaState {
        controls: Mutex::new(None),
        data_dir,
        cover_path: Mutex::new(None),
    };

    #[cfg(target_os = "windows")]
    let hwnd = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .map(|handle| handle.0);
    #[cfg(not(target_os = "windows"))]
    let hwnd = None;

    let config = PlatformConfig {
        dbus_name: "miscplayer",
        display_name: "MiscPlayer",
        hwnd,
    };

    match MediaControls::new(config) {
        Ok(mut controls) => {
            let handle = app.clone();
            match controls.attach(move |event| handle_event(&handle, event)) {
                Ok(()) => {
                    *state
                        .controls
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(controls);
                }
                Err(err) => eprintln!("[media] could not attach SMTC handler: {err}"),
            }
        }
        Err(err) => eprintln!("[media] SMTC is unavailable: {err}"),
    }
    state
}

impl MediaState {
    /// Publish the current track to the OS media overlay.
    ///
    /// `cover` is the same `data:image/...;base64,...` URI used by the UI;
    /// SMTC needs a file URI, so the image is materialised in the app data dir.
    pub fn set_metadata(
        &self,
        title: &str,
        artist: &str,
        album: &str,
        cover: Option<&str>,
        duration: f64,
    ) -> Result<(), String> {
        let mut guard = self
            .controls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(controls) = guard.as_mut() else {
            return Ok(());
        };

        let new_cover = prepare_cover(&self.data_dir, cover);
        let cover_url = new_cover
            .as_ref()
            .map(|path| format!("file://{}", path.display()));
        let metadata = MediaMetadata {
            title: Some(title),
            artist: Some(artist),
            album: Some(album),
            cover_url: cover_url.as_deref(),
            duration: Some(Duration::from_secs_f64(duration.max(0.0))),
        };
        controls
            .set_metadata(metadata)
            .map_err(|err| format!("SMTC metadata: {err}"))?;

        // Remove the previous cover file only after SMTC accepted the new one.
        let mut current = self
            .cover_path
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if *current != new_cover {
            if let Some(old) = current.take() {
                let _ = fs::remove_file(old);
            }
            *current = new_cover;
        }
        Ok(())
    }

    /// Publish playback status and timeline position.
    pub fn set_playback(&self, status: &str, position: f64) -> Result<(), String> {
        let mut guard = self
            .controls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(controls) = guard.as_mut() else {
            return Ok(());
        };

        let position = MediaPosition(Duration::from_secs_f64(position.max(0.0)));
        let playback = match status {
            "playing" => MediaPlayback::Playing {
                progress: Some(position),
            },
            "paused" => MediaPlayback::Paused {
                progress: Some(position),
            },
            _ => MediaPlayback::Stopped,
        };
        controls
            .set_playback(playback)
            .map_err(|err| format!("SMTC playback: {err}"))
    }
}

fn handle_event(app: &AppHandle, event: MediaControlEvent) {
    match event {
        MediaControlEvent::Play => {
            let _ = app.emit("player-action", "play");
        }
        MediaControlEvent::Pause => {
            let _ = app.emit("player-action", "pause");
        }
        MediaControlEvent::Toggle => {
            let _ = app.emit("player-action", "toggle");
        }
        MediaControlEvent::Next => {
            let _ = app.emit("player-action", "next");
        }
        MediaControlEvent::Previous => {
            let _ = app.emit("player-action", "prev");
        }
        MediaControlEvent::Stop => {
            let _ = app.emit("player-action", "stop");
        }
        MediaControlEvent::SetPosition(position) => {
            let _ = app.emit("media-seek", position.0.as_secs_f64());
        }
        MediaControlEvent::SeekBy(direction, duration) => {
            let seconds = duration.as_secs_f64();
            let delta = match direction {
                SeekDirection::Forward => seconds,
                SeekDirection::Backward => -seconds,
            };
            let _ = app.emit("media-seek-by", delta);
        }
        MediaControlEvent::Raise => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        _ => {}
    }
}

/// Decode a `data:image/...;base64,...` URI into a stable file inside
/// `data_dir` and return its path. Returns `None` for missing/invalid images.
fn prepare_cover(data_dir: &PathBuf, cover: Option<&str>) -> Option<PathBuf> {
    let cover = cover?;
    let (header, payload) = cover.split_once(',')?;
    if !header.starts_with("data:image/") || !header.contains(";base64") {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .ok()?;
    if bytes.is_empty() || bytes.len() > 4 * 1024 * 1024 {
        return None;
    }
    let ext = if header.contains("image/png") {
        "png"
    } else if header.contains("image/webp") {
        "webp"
    } else if header.contains("image/bmp") {
        "bmp"
    } else if header.contains("image/gif") {
        "gif"
    } else {
        "jpg"
    };

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in &bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let _ = fs::create_dir_all(data_dir);
    let path = data_dir.join(format!("smtc-cover-{hash:016x}.{ext}"));
    if !path.exists() {
        fs::write(&path, &bytes).ok()?;
    }
    Some(path)
}
