//! Data structures shared between the Rust backend and the web frontend.
//!
//! All structs serialize to camelCase JSON so the vanilla JS frontend can use
//! the objects returned by Tauri commands without any mapping layer.

use serde::{Deserialize, Serialize};

/// One audio track discovered on disk and enriched with tags via `lofty`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// Stable identifier — the absolute file path.
    pub id: String,
    /// Absolute file path (used with the Tauri asset protocol).
    pub path: String,
    /// File name including extension.
    pub file_name: String,
    /// Track title (falls back to the file stem when the tag is missing).
    pub title: String,
    /// Performing artist ("Неизвестный исполнитель" when the tag is missing).
    pub artist: String,
    /// Album title (empty string when the tag is missing).
    pub album: String,
    /// Duration in seconds (0.0 when it could not be determined).
    pub duration: f64,
    /// Embedded cover art as a `data:image/...;base64,...` URI.
    pub cover: Option<String>,
    /// ReplayGain gain in dB (track gain, falling back to album gain), if tagged.
    #[serde(default)]
    pub replay_gain: Option<f64>,
    /// ReplayGain peak (linear, typically 0..1), if tagged.
    #[serde(default)]
    pub replay_peak: Option<f64>,
}

/// Result of scanning a folder with music.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    /// Folder that was scanned (absolute path).
    pub folder: String,
    /// Tracks sorted by artist, then title.
    pub tracks: Vec<Track>,
    /// Number of supported audio files that could not be parsed and were skipped.
    pub skipped: usize,
}

/// Result of opening a path passed on the command line ("Открыть с помощью").
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTargetResult {
    /// Folder that was scanned (the folder itself, or the parent of the file).
    pub folder: String,
    /// Tracks sorted by artist, then title.
    pub tracks: Vec<Track>,
    /// Number of supported audio files that could not be parsed and were skipped.
    pub skipped: usize,
    /// Absolute path of the file to start playing, when a file was opened.
    pub target_track_id: Option<String>,
}
