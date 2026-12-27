//! Listening history persistence.
//!
//! Every playback session is stored as one [`HistoryEntry`] in
//! `<app_data_dir>/history.json`. The frontend computes statistics (activity
//! chart, top tracks/artists) from the raw list, so the backend only has to
//! append, update and clear entries.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// Upper bound for stored sessions; the oldest entries are dropped first.
const MAX_ENTRIES: usize = 5000;
/// Sessions shorter than this (in seconds) are discarded as accidental taps.
const MIN_LISTENED_SECONDS: f64 = 2.0;

/// One playback session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    /// Monotonic identifier assigned by the backend.
    pub id: u64,
    /// Absolute file path (track id).
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    /// Track duration in seconds (0 when unknown).
    pub duration: f64,
    /// Unix timestamp in milliseconds when playback started.
    pub started_at: i64,
    /// Seconds actually listened to.
    pub listened: f64,
    /// True when the track played to its end.
    pub completed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct HistoryFile {
    next_id: u64,
    entries: Vec<HistoryEntry>,
}

/// Shared in-memory history guarded by Tauri's `State` extractor.
pub struct HistoryState {
    path: PathBuf,
    data: Mutex<HistoryFile>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

impl HistoryState {
    /// Load the history file from `data_dir` (missing/corrupt files yield an
    /// empty history; the file is recreated on the next save).
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join("history.json");
        let mut data: HistoryFile = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        if data.entries.len() > MAX_ENTRIES {
            let drop_count = data.entries.len() - MAX_ENTRIES;
            data.entries.drain(..drop_count);
        }
        let max_id = data.entries.iter().map(|entry| entry.id).max().unwrap_or(0);
        if data.next_id <= max_id {
            data.next_id = max_id + 1;
        }
        Self {
            path,
            data: Mutex::new(data),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HistoryFile> {
        self.data
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn save(&self, data: &HistoryFile) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                format!("Не удалось создать папку для истории прослушиваний: {err}")
            })?;
        }
        let json = serde_json::to_string(data)
            .map_err(|err| format!("Не удалось сохранить историю: {err}"))?;
        fs::write(&self.path, json)
            .map_err(|err| format!("Не удалось записать историю {}: {err}", self.path.display()))
    }

    /// All stored entries, oldest first.
    pub fn snapshot(&self) -> Vec<HistoryEntry> {
        self.lock().entries.clone()
    }

    /// Record the start of a new playback session.
    pub fn start(
        &self,
        track_id: String,
        title: String,
        artist: String,
        album: String,
        duration: f64,
    ) -> Result<HistoryEntry, String> {
        let mut data = self.lock();
        let id = data.next_id.max(1);
        data.next_id = id + 1;
        let entry = HistoryEntry {
            id,
            track_id,
            title,
            artist,
            album,
            duration: if duration.is_finite() && duration > 0.0 {
                duration
            } else {
                0.0
            },
            started_at: now_ms(),
            listened: 0.0,
            completed: false,
        };
        data.entries.push(entry.clone());
        if data.entries.len() > MAX_ENTRIES {
            let drop_count = data.entries.len() - MAX_ENTRIES;
            data.entries.drain(..drop_count);
        }
        self.save(&data)?;
        Ok(entry)
    }

    /// Finalise a session. Very short sessions that did not finish are
    /// dropped; everything else updates the listened time and completion flag.
    pub fn finish(&self, id: u64, listened: f64, completed: bool) -> Result<(), String> {
        let mut data = self.lock();
        let listened = if listened.is_finite() && listened > 0.0 {
            round2(listened)
        } else {
            0.0
        };
        let Some(index) = data.entries.iter().position(|entry| entry.id == id) else {
            return Ok(());
        };
        if !completed && listened < MIN_LISTENED_SECONDS {
            data.entries.remove(index);
        } else {
            let entry = &mut data.entries[index];
            if listened > entry.listened {
                entry.listened = listened;
            }
            if completed {
                entry.completed = true;
            }
        }
        self.save(&data)
    }

    /// Forget every recorded session.
    pub fn clear(&self) -> Result<(), String> {
        let mut data = self.lock();
        data.entries.clear();
        self.save(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("miscplayer-history-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn records_updates_and_drops_short_sessions() {
        let dir = temp_dir("basic");
        let state = HistoryState::load(&dir);

        let first = state
            .start(
                "a.mp3".to_string(),
                "A".to_string(),
                "Artist".to_string(),
                String::new(),
                120.0,
            )
            .unwrap();
        state.finish(first.id, 45.5, false).unwrap();

        let second = state
            .start(
                "b.mp3".to_string(),
                "B".to_string(),
                "Artist".to_string(),
                String::new(),
                90.0,
            )
            .unwrap();
        state.finish(second.id, 0.4, false).unwrap();

        let third = state
            .start(
                "c.mp3".to_string(),
                "C".to_string(),
                "Artist".to_string(),
                String::new(),
                90.0,
            )
            .unwrap();
        state.finish(third.id, 1.0, true).unwrap();

        let entries = state.snapshot();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].track_id, "a.mp3");
        assert_eq!(entries[0].listened, 45.5);
        assert!(!entries[0].completed);
        assert_eq!(entries[1].track_id, "c.mp3");
        assert!(entries[1].completed);

        // Reload from disk: ids stay unique and continue after the last one.
        let reloaded = HistoryState::load(&dir);
        assert_eq!(reloaded.snapshot().len(), 2);
        let fourth = reloaded
            .start(
                "d.mp3".to_string(),
                "D".to_string(),
                "Artist".to_string(),
                String::new(),
                60.0,
            )
            .unwrap();
        assert!(fourth.id > third.id);

        reloaded.clear().unwrap();
        assert!(reloaded.snapshot().is_empty());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn keeps_existing_listened_time_on_smaller_updates() {
        let dir = temp_dir("progress");
        let state = HistoryState::load(&dir);
        let entry = state
            .start(
                "a.mp3".to_string(),
                "A".to_string(),
                "Artist".to_string(),
                String::new(),
                120.0,
            )
            .unwrap();
        state.finish(entry.id, 30.0, false).unwrap();
        state.finish(entry.id, 10.0, false).unwrap();
        state.finish(entry.id, 30.0, true).unwrap();
        let entries = state.snapshot();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].listened, 30.0);
        assert!(entries[0].completed);
        fs::remove_dir_all(&dir).ok();
    }
}
