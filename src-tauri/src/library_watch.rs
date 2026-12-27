//! Lightweight library watcher for automatic rescanning.
//!
//! Instead of pulling in a platform filesystem-notification crate, a small
//! background thread polls the music folder every few seconds and compares an
//! order-independent signature of the audio files (path + size + modification
//! time). When the signature changes it emits `library-changed` and the
//! frontend rescans the folder. Polling only runs while `autoRefresh` is on and
//! a music folder is configured; for a typical local library the cost is a few
//! `stat` calls per tick.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};
use walkdir::WalkDir;

use crate::config::AppState;
use crate::scanner;

/// How often the music folder is checked for changes.
const POLL_INTERVAL: Duration = Duration::from_millis(2500);

/// Start the watcher thread. It runs for the lifetime of the process.
pub fn spawn(app: &AppHandle) {
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("library-watch".into())
        .spawn(move || watch_loop(handle));
    if let Err(err) = spawned {
        eprintln!("[watch] could not start library watcher: {err}");
    }
}

fn watch_loop(app: AppHandle) {
    // Folder the current `last_signature` belongs to.
    let mut watched_folder: Option<String> = None;
    let mut last_signature: Option<u64> = None;

    loop {
        std::thread::sleep(POLL_INTERVAL);

        let config = app.state::<AppState>().snapshot();
        if !config.auto_refresh {
            watched_folder = None;
            last_signature = None;
            continue;
        }
        let Some(folder) = config.music_folder.filter(|folder| !folder.is_empty()) else {
            watched_folder = None;
            last_signature = None;
            continue;
        };

        let signature = folder_signature(Path::new(&folder));
        if watched_folder.as_deref() != Some(folder.as_str()) {
            // First tick after selecting a folder (or enabling auto-refresh):
            // remember the baseline without firing an event.
            watched_folder = Some(folder);
            last_signature = signature;
            continue;
        }

        let Some(signature) = signature else {
            // Folder is temporarily unavailable (removed drive, etc.): keep
            // the last signature and wait until it comes back.
            continue;
        };
        if let Some(previous) = last_signature {
            if previous != signature {
                last_signature = Some(signature);
                let _ = app.emit("library-changed", ());
            }
        } else {
            last_signature = Some(signature);
        }
    }
}

/// Order-independent fingerprint of all supported audio files under `folder`.
/// Returns `None` when the folder does not exist or cannot be read.
fn folder_signature(folder: &Path) -> Option<u64> {
    if !folder.is_dir() {
        return None;
    }
    let mut total: u64 = 0;
    let mut count: u64 = 0;
    for entry in WalkDir::new(folder)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if !scanner::is_supported_audio(path) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);

        let mut hasher = DefaultHasher::new();
        path.to_string_lossy().hash(&mut hasher);
        metadata.len().hash(&mut hasher);
        modified.hash(&mut hasher);
        // Wrapping addition makes the result independent of walk order.
        total = total.wrapping_add(hasher.finish());
        count = count.wrapping_add(1);
    }
    Some(total ^ count.rotate_left(32))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "miscplayer-watch-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn signature_changes_when_audio_files_are_added_or_removed() {
        let dir = temp_dir("sig");
        let base = folder_signature(&dir).unwrap();
        assert_eq!(base, folder_signature(&dir).unwrap());

        // Non-audio files are ignored.
        std::fs::write(dir.join("notes.txt"), b"hello").unwrap();
        assert_eq!(folder_signature(&dir).unwrap(), base);

        std::fs::write(dir.join("song.mp3"), b"audio bytes").unwrap();
        let with_song = folder_signature(&dir).unwrap();
        assert_ne!(with_song, base);

        // Unsupported extensions do not affect the signature.
        std::fs::write(dir.join("cover.jpg"), b"image").unwrap();
        assert_eq!(folder_signature(&dir).unwrap(), with_song);

        std::fs::remove_file(dir.join("song.mp3")).unwrap();
        assert_eq!(folder_signature(&dir).unwrap(), base);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_folder_has_no_signature() {
        assert!(folder_signature(Path::new("Z:\\definitely\\missing\\miscplayer")).is_none());
    }
}
