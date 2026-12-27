//! Persistent application configuration and shared backend state.
//!
//! The config lives in `%APPDATA%\com.miscplayer.desktop\config.json`
//! (`app_data_dir()/config.json`) and is cached in memory behind a `Mutex`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Equalizer band count (60Hz, 230Hz, 910Hz, 3.6kHz, 14kHz).
pub const EQ_BANDS: usize = 5;
/// Lowest allowed equalizer gain in dB.
pub const EQ_MIN_DB: f32 = -12.0;
/// Highest allowed equalizer gain in dB.
pub const EQ_MAX_DB: f32 = 12.0;

/// Everything persisted between launches.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppConfig {
    /// Last selected music folder (absolute path).
    pub music_folder: Option<String>,
    /// Output volume, 0.0..=1.0.
    pub volume: f32,
    /// Muted flag (the previous volume is kept in `volume`).
    pub muted: bool,
    /// Id (absolute path) of the last played track.
    pub last_track: Option<String>,
    /// Playback position inside `last_track`, in seconds.
    pub position: f64,
    /// Accent palette: "emerald" | "violet" | "amber" | "ice".
    pub accent: String,
    /// Track ids marked as favourites.
    pub favorites: Vec<String>,
    /// User-defined track order (track ids = absolute paths). Empty means the
    /// default alphabetical order. Applied by `scan_folder`; ids not present
    /// in the scanned folder are ignored and new tracks are appended at the end.
    pub track_order: Vec<String>,
    /// Active equalizer preset name, or "custom" after manual edits.
    pub eq_preset: String,
    /// Equalizer gains in dB for the five bands (-12.0..=12.0).
    pub eq_bands: Vec<f32>,
    /// Repeat mode: "off" | "all" | "one".
    pub repeat: String,
    /// Shuffle playback flag.
    pub shuffle: bool,
    /// Keep the window above other windows.
    pub always_on_top: bool,
    /// Compact (mini player) window mode.
    pub compact: bool,
    /// Width of the compact mini player in logical pixels (360..=720).
    pub compact_width: f64,
    /// Automatically rescan the music folder when files are added or removed.
    pub auto_refresh: bool,
    /// Last known normal-window outer top-left X in physical pixels.
    pub window_x: Option<i32>,
    /// Last known normal-window outer top-left Y in physical pixels.
    pub window_y: Option<i32>,
    /// Last known normal-window width in logical pixels (820..=10000).
    pub window_width: u32,
    /// Last known normal-window height in logical pixels (540..=10000).
    pub window_height: u32,
    /// Active library sort column: "title" | "artist" | "album" | "duration" | "fileName".
    pub sort_field: Option<String>,
    /// Sort direction: "asc" | "desc".
    pub sort_dir: String,
    /// Apply ReplayGain tags for volume normalisation.
    pub normalize_volume: bool,
    /// Crossfade duration between tracks in seconds (0..=12, 0 = off).
    pub crossfade_sec: u32,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            music_folder: None,
            volume: 0.8,
            muted: false,
            last_track: None,
            position: 0.0,
            accent: "emerald".to_string(),
            favorites: Vec::new(),
            track_order: Vec::new(),
            eq_preset: "Flat".to_string(),
            eq_bands: vec![0.0; EQ_BANDS],
            repeat: "off".to_string(),
            shuffle: false,
            always_on_top: false,
            compact: false,
            compact_width: 400.0,
            auto_refresh: true,
            window_x: None,
            window_y: None,
            window_width: 1180,
            window_height: 760,
            sort_field: None,
            sort_dir: "asc".to_string(),
            normalize_volume: false,
            crossfade_sec: 0,
        }
    }
}

impl AppConfig {
    /// Clamp / normalise values received from disk or from the frontend so a
    /// malformed config can never break the audio engine or the UI.
    pub fn sanitized(mut self) -> Self {
        self.volume = if self.volume.is_finite() {
            self.volume.clamp(0.0, 1.0)
        } else {
            0.8
        };
        if !self.position.is_finite() || self.position < 0.0 {
            self.position = 0.0;
        }
        if !matches!(self.accent.as_str(), "emerald" | "violet" | "amber" | "ice") {
            self.accent = "emerald".to_string();
        }
        if !matches!(self.repeat.as_str(), "off" | "all" | "one") {
            self.repeat = "off".to_string();
        }
        self.eq_bands.truncate(EQ_BANDS);
        while self.eq_bands.len() < EQ_BANDS {
            self.eq_bands.push(0.0);
        }
        for gain in &mut self.eq_bands {
            *gain = if gain.is_finite() {
                gain.clamp(EQ_MIN_DB, EQ_MAX_DB)
            } else {
                0.0
            };
        }
        if self.eq_preset.is_empty() {
            self.eq_preset = "Flat".to_string();
        }
        // Deduplicate favourites while preserving order.
        let mut seen = std::collections::HashSet::new();
        self.favorites.retain(|id| seen.insert(id.clone()));
        // Same for the custom track order: drop empty entries and duplicates.
        let mut seen_order = std::collections::HashSet::new();
        self.track_order
            .retain(|id| !id.is_empty() && seen_order.insert(id.clone()));
        if self.music_folder.as_deref() == Some("") {
            self.music_folder = None;
        }
        self.compact_width = if self.compact_width.is_finite() {
            self.compact_width.clamp(360.0, 720.0)
        } else {
            400.0
        };
        if !self.sort_field.as_deref().is_some_and(|field| {
            matches!(
                field,
                "title" | "artist" | "album" | "duration" | "fileName"
            )
        }) {
            self.sort_field = None;
        }
        if !matches!(self.sort_dir.as_str(), "asc" | "desc") {
            self.sort_dir = "asc".to_string();
        }
        self.window_width = self.window_width.clamp(820, 10_000);
        self.window_height = self.window_height.clamp(540, 10_000);
        self.crossfade_sec = self.crossfade_sec.min(12);
        self
    }
}

/// In-memory backend state guarded by Tauri's `State` extractor.
pub struct AppState {
    config: Mutex<AppConfig>,
    config_path: PathBuf,
    /// Window size (logical px) remembered before entering compact mode.
    pub main_window_size: Mutex<Option<(f64, f64)>>,
    /// Path passed on the command line (folder or audio file) to open once
    /// the frontend is ready. Consumed by `take_launch_target`.
    pending_open: Mutex<Option<String>>,
}

impl AppState {
    pub fn new(config_path: PathBuf, config: AppConfig) -> Self {
        Self {
            config: Mutex::new(config.sanitized()),
            config_path,
            main_window_size: Mutex::new(None),
            pending_open: Mutex::new(None),
        }
    }

    /// Remember a path from the command line that the frontend should open.
    pub fn set_pending_open(&self, path: Option<String>) {
        *self
            .pending_open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = path;
    }

    /// Take (and clear) the path remembered by [`Self::set_pending_open`].
    pub fn take_pending_open(&self) -> Option<String> {
        self.pending_open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// Clone of the current config.
    pub fn snapshot(&self) -> AppConfig {
        self.config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Directory holding the config and auxiliary caches (app data dir).
    pub fn data_dir(&self) -> &Path {
        self.config_path.parent().unwrap_or_else(|| Path::new("."))
    }

    /// Mutate the in-memory config and write it to disk.
    pub fn update<F>(&self, mutate: F) -> Result<AppConfig, String>
    where
        F: FnOnce(&mut AppConfig),
    {
        let mut guard = self
            .config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        mutate(&mut guard);
        let updated = guard.clone().sanitized();
        *guard = updated.clone();
        write_config(&self.config_path, &updated)?;
        Ok(updated)
    }

    /// Replace the whole config (used by the `save_config` command).
    pub fn replace(&self, config: AppConfig) -> Result<AppConfig, String> {
        let sanitized = config.sanitized();
        let mut guard = self
            .config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = sanitized.clone();
        write_config(&self.config_path, &sanitized)?;
        Ok(sanitized)
    }
}

/// Read the config from disk. A missing or corrupted file yields defaults.
pub fn load_config(path: &Path) -> AppConfig {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
            Ok(config) => config.sanitized(),
            Err(err) => {
                eprintln!("[config] ignoring malformed config at {path:?}: {err}");
                AppConfig::default()
            }
        },
        Err(_) => AppConfig::default(),
    }
}

/// Serialize the config as pretty JSON and write it to disk.
pub fn write_config(path: &Path, config: &AppConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Не удалось создать папку настроек {parent:?}: {err}"))?;
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|err| format!("Не удалось сериализовать настройки: {err}"))?;
    fs::write(path, json).map_err(|err| format!("Не удалось сохранить настройки {path:?}: {err}"))
}
