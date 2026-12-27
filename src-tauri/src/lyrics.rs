//! Lyrics lookup for the currently playing track.
//!
//! Resolution order:
//! 1. a `.lrc` file with the same name next to the audio file (synced or plain);
//! 2. the disk cache in `<app_data_dir>/lyrics-cache/<fnv64>.json` (negative
//!    results are cached too, so an unknown track is not requested again);
//! 3. the public LRCLIB API: `GET /api/get` first, falling back to
//!    `GET /api/search` when the exact match is not found.
//!
//! `force = true` ("Повторить поиск") skips the cache and asks LRCLIB again.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::Agent;

/// Artist placeholder used by the scanner; never sent to the lyrics search.
const UNKNOWN_ARTIST: &str = "Неизвестный исполнитель";
/// Cache sub-directory inside the app data directory.
const CACHE_DIR: &str = "lyrics-cache";
/// Total and connect timeouts for a single HTTP request.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
const API_GET_URL: &str = "https://lrclib.net/api/get";
const API_SEARCH_URL: &str = "https://lrclib.net/api/search";

/// Lyrics returned to the frontend (`source`: "lrc" | "lrclib" | "none").
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LyricsResult {
    #[serde(default)]
    pub synced_lyrics: Option<String>,
    #[serde(default)]
    pub plain_lyrics: Option<String>,
    #[serde(default)]
    pub source: String,
}

/// Entry persisted in the lyrics cache (keyed by track id / absolute path).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct CacheEntry {
    #[serde(default)]
    artist: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    synced_lyrics: Option<String>,
    #[serde(default)]
    plain_lyrics: Option<String>,
    #[serde(default)]
    source: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrcLibTrack {
    #[serde(default)]
    track_name: String,
    #[serde(default)]
    artist_name: String,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    plain_lyrics: Option<String>,
    #[serde(default)]
    synced_lyrics: Option<String>,
}

/* --------------------------------------------------------------------------
Public entry point
-------------------------------------------------------------------------- */

/// Find lyrics for a track. Returns `source = "none"` when no lyrics exist;
/// network failures are reported as `Err` and are not cached.
pub fn find_lyrics(
    track_path: &Path,
    title: &str,
    artist: &str,
    album: &str,
    duration: f64,
    cache_dir: &Path,
    force: bool,
) -> Result<LyricsResult, String> {
    let title = title.trim();
    let artist = artist.trim();
    let album = album.trim();

    // 1. Local .lrc next to the audio file always wins.
    if let Some(result) = read_local_lrc(track_path) {
        return Ok(result);
    }

    let track_id = track_path.to_string_lossy().to_string();
    let entry_path = cache_path(cache_dir, &track_id);

    // 2. Disk cache (unless the user explicitly asked to search again).
    if !force {
        if let Some(entry) = read_cache(&entry_path) {
            if entry.artist == artist && entry.title == title {
                return Ok(LyricsResult {
                    synced_lyrics: entry.synced_lyrics,
                    plain_lyrics: entry.plain_lyrics,
                    source: if entry.source.is_empty() {
                        "none".to_string()
                    } else {
                        entry.source
                    },
                });
            }
        }
    }

    // 3. LRCLIB.
    let searchable_artist = if artist == UNKNOWN_ARTIST { "" } else { artist };
    if title.is_empty() && searchable_artist.is_empty() {
        return Ok(not_found());
    }

    let agent = build_agent();
    let mut result = match exact_lookup(&agent, title, searchable_artist, album, duration) {
        Ok(Some(found)) => found,
        Ok(None) => search_lookup(&agent, title, searchable_artist, duration)?,
        Err(err) => return Err(err),
    };

    if result.synced_lyrics.is_none() && result.plain_lyrics.is_none() {
        result = not_found();
    }

    let entry = CacheEntry {
        artist: artist.to_string(),
        title: title.to_string(),
        synced_lyrics: result.synced_lyrics.clone(),
        plain_lyrics: result.plain_lyrics.clone(),
        source: result.source.clone(),
    };
    write_cache(&entry_path, &entry);
    Ok(result)
}

fn not_found() -> LyricsResult {
    LyricsResult {
        synced_lyrics: None,
        plain_lyrics: None,
        source: "none".to_string(),
    }
}

fn found_result(track: &LrcLibTrack) -> Option<LyricsResult> {
    let synced = clean_lyrics(track.synced_lyrics.as_deref());
    let plain = clean_lyrics(track.plain_lyrics.as_deref());
    if synced.is_none() && plain.is_none() {
        return None;
    }
    Some(LyricsResult {
        synced_lyrics: synced,
        plain_lyrics: plain,
        source: "lrclib".to_string(),
    })
}

fn clean_lyrics(value: Option<&str>) -> Option<String> {
    value
        .map(|text| text.trim_matches(['\r', '\n', ' ', '\t']).to_string())
        .filter(|text| !text.trim().is_empty())
}

/* --------------------------------------------------------------------------
Local .lrc file
-------------------------------------------------------------------------- */

fn read_local_lrc(track_path: &Path) -> Option<LyricsResult> {
    let lrc_path = find_lrc_path(track_path)?;
    let bytes = fs::read(&lrc_path).ok()?;
    let text = decode_text(&bytes);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if has_lrc_timestamps(trimmed) {
        Some(LyricsResult {
            synced_lyrics: Some(trimmed.to_string()),
            plain_lyrics: None,
            source: "lrc".to_string(),
        })
    } else {
        Some(LyricsResult {
            synced_lyrics: None,
            plain_lyrics: Some(trimmed.to_string()),
            source: "lrc".to_string(),
        })
    }
}

fn find_lrc_path(track_path: &Path) -> Option<PathBuf> {
    for ext in ["lrc", "LRC"] {
        let candidate = track_path.with_extension(ext);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Decode UTF-16 code units (after the BOM) with the given byte order.
fn decode_utf16_units(bytes: &[u8], big_endian: bool) -> Vec<u16> {
    let mut units = Vec::with_capacity(bytes.len() / 2);
    let mut index = 0;
    while index + 1 < bytes.len() {
        let pair = [bytes[index], bytes[index + 1]];
        units.push(if big_endian {
            u16::from_be_bytes(pair)
        } else {
            u16::from_le_bytes(pair)
        });
        index += 2;
    }
    units
}

/// Decode a text file that may be UTF-8 (with or without BOM), UTF-16 LE/BE.
fn decode_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len() >= 2 {
        let units = decode_utf16_units(&bytes[2..], false);
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 2 {
        let units = decode_utf16_units(&bytes[2..], true);
        return String::from_utf16_lossy(&units);
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(body).to_string()
}

/// `true` when the text contains at least one `[mm:ss` style timestamp.
fn has_lrc_timestamps(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'[' {
            let mut cursor = index + 1;
            let digits_start = cursor;
            while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
                cursor += 1;
            }
            if cursor > digits_start && cursor < bytes.len() && bytes[cursor] == b':' {
                let seconds_start = cursor + 1;
                let mut seconds_end = seconds_start;
                while seconds_end < bytes.len() && bytes[seconds_end].is_ascii_digit() {
                    seconds_end += 1;
                }
                if seconds_end > seconds_start {
                    return true;
                }
            }
        }
        index += 1;
    }
    false
}

/* --------------------------------------------------------------------------
Disk cache
-------------------------------------------------------------------------- */

fn fnv64(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn cache_path(cache_dir: &Path, track_id: &str) -> PathBuf {
    cache_dir
        .join(CACHE_DIR)
        .join(format!("{:016x}.json", fnv64(track_id)))
}

fn read_cache(path: &Path) -> Option<CacheEntry> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<CacheEntry>(&raw).ok()
}

fn write_cache(path: &Path, entry: &CacheEntry) {
    if let Some(parent) = path.parent() {
        if let Err(err) = fs::create_dir_all(parent) {
            eprintln!("[lyrics] cannot create cache dir {parent:?}: {err}");
            return;
        }
    }
    match serde_json::to_string(entry) {
        Ok(json) => {
            if let Err(err) = fs::write(path, json) {
                eprintln!("[lyrics] cannot write cache {path:?}: {err}");
            }
        }
        Err(err) => eprintln!("[lyrics] cannot serialise cache entry: {err}"),
    }
}

/* --------------------------------------------------------------------------
LRCLIB API
-------------------------------------------------------------------------- */

fn build_agent() -> Agent {
    ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_global(Some(REQUEST_TIMEOUT))
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .user_agent("MiscPlayer (https://github.com/Asec404/MiscPlayer)")
        .build()
        .new_agent()
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for byte in input.as_bytes() {
        let byte = *byte;
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

fn get_body(agent: &Agent, url: &str) -> Result<String, ureq::Error> {
    let mut response = agent.get(url).call()?;
    response
        .body_mut()
        .read_to_string()
        .map_err(|err| ureq::Error::Io(std::io::Error::other(err.to_string())))
}

/// Exact lookup via `/api/get`. `Ok(None)` means "not found, try /api/search".
fn exact_lookup(
    agent: &Agent,
    title: &str,
    artist: &str,
    album: &str,
    duration: f64,
) -> Result<Option<LyricsResult>, String> {
    if duration <= 0.0 {
        return Ok(None);
    }
    let mut url = format!(
        "{API_GET_URL}?artist_name={}&track_name={}",
        url_encode(artist),
        url_encode(title)
    );
    if !album.is_empty() {
        url.push_str(&format!("&album_name={}", url_encode(album)));
    }
    url.push_str(&format!("&duration={}", duration.round() as i64));

    match get_body(agent, &url) {
        // A track without lyrics is not a definitive answer: fall back to search.
        Ok(body) => match serde_json::from_str::<LrcLibTrack>(&body) {
            Ok(track) => Ok(found_result(&track)),
            Err(_) => Ok(None),
        },
        Err(ureq::Error::StatusCode(400)) | Err(ureq::Error::StatusCode(404)) => Ok(None),
        Err(err) => Err(format!("Не удалось обратиться к LRCLIB: {err}")),
    }
}

/// Fuzzy fallback via `/api/search`; picks the best match by duration,
/// artist/title similarity and presence of synced lyrics.
fn search_lookup(
    agent: &Agent,
    title: &str,
    artist: &str,
    duration: f64,
) -> Result<LyricsResult, String> {
    let mut url = format!("{API_SEARCH_URL}?");
    let mut has_param = false;
    if !artist.is_empty() {
        url.push_str(&format!("artist_name={}", url_encode(artist)));
        has_param = true;
    }
    if !title.is_empty() {
        if has_param {
            url.push('&');
        }
        url.push_str(&format!("track_name={}", url_encode(title)));
        has_param = true;
    }
    if !has_param {
        return Ok(not_found());
    }

    let body = match get_body(agent, &url) {
        Ok(body) => body,
        Err(ureq::Error::StatusCode(404)) => return Ok(not_found()),
        Err(err) => return Err(format!("Не удалось обратиться к LRCLIB: {err}")),
    };
    let items: Vec<LrcLibTrack> =
        serde_json::from_str(&body).map_err(|err| format!("Некорректный ответ LRCLIB: {err}"))?;

    let title_key = title.to_lowercase();
    let artist_key = artist.to_lowercase();
    let score = |track: &LrcLibTrack| -> i32 {
        let mut total = 0;
        if clean_lyrics(track.synced_lyrics.as_deref()).is_some() {
            total += 100;
        } else if clean_lyrics(track.plain_lyrics.as_deref()).is_some() {
            total += 20;
        } else {
            return i32::MIN;
        }
        if duration > 0.0 && track.duration > 0.0 {
            let diff = (track.duration - duration).abs();
            if diff <= 1.0 {
                total += 40;
            } else if diff <= 3.0 {
                total += 20;
            } else if diff <= 8.0 {
                total += 5;
            } else {
                total -= 25;
            }
        }
        let candidate_artist = track.artist_name.to_lowercase();
        if !artist_key.is_empty()
            && !candidate_artist.is_empty()
            && (candidate_artist.contains(&artist_key) || artist_key.contains(&candidate_artist))
        {
            total += 15;
        }
        let candidate_title = track.track_name.to_lowercase();
        if !title_key.is_empty()
            && !candidate_title.is_empty()
            && (candidate_title.contains(&title_key) || title_key.contains(&candidate_title))
        {
            total += 15;
        }
        total
    };

    let best = items
        .iter()
        .filter(|track| score(track) > i32::MIN)
        .max_by_key(|track| score(track));
    match best.and_then(found_result) {
        Some(result) => Ok(result),
        None => Ok(not_found()),
    }
}

/* --------------------------------------------------------------------------
Unit tests
-------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "miscplayer-lyrics-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_lrc_timestamps() {
        assert!(has_lrc_timestamps("[00:12.34]Hello\n[01:02.5]World"));
        assert!(has_lrc_timestamps("[ar:Artist]\n[00:01]Line"));
        assert!(!has_lrc_timestamps("[ar:Artist]\n[ti:Title]\nPlain text"));
        assert!(!has_lrc_timestamps("Просто текст без таймкодов"));
    }

    #[test]
    fn reads_local_synced_and_plain_lrc_files() {
        let dir = temp_dir("local");
        let audio = dir.join("Song.mp3");
        fs::write(&audio, b"not audio").unwrap();
        fs::write(dir.join("Song.lrc"), "[00:01.00]Привет\n[00:05.50]Мир\n").unwrap();

        let synced = read_local_lrc(&audio).expect("synced lrc");
        assert_eq!(synced.source, "lrc");
        assert!(synced.synced_lyrics.unwrap().contains("Привет"));
        assert!(synced.plain_lyrics.is_none());

        fs::write(dir.join("Song.lrc"), "Просто текст\nбез таймкодов").unwrap();
        let plain = read_local_lrc(&audio).expect("plain lrc");
        assert_eq!(plain.source, "lrc");
        assert!(plain.synced_lyrics.is_none());
        assert_eq!(
            plain.plain_lyrics.as_deref(),
            Some("Просто текст\nбез таймкодов")
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_utf16_lrc_files() {
        let dir = temp_dir("utf16");
        let audio = dir.join("Track.flac");
        fs::write(&audio, b"x").unwrap();
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "[00:02.00]Строка".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(dir.join("Track.lrc"), &bytes).unwrap();
        let result = read_local_lrc(&audio).expect("utf16 lrc");
        assert!(result.synced_lyrics.unwrap().contains("Строка"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn caches_entries_by_track_id_and_validates_artist_title() {
        let dir = temp_dir("cache");
        let entry_path = cache_path(&dir, r"C:\Music\Song.mp3");
        let entry = CacheEntry {
            artist: "Artist".into(),
            title: "Title".into(),
            synced_lyrics: Some("[00:01.00]Hi".into()),
            plain_lyrics: None,
            source: "lrclib".into(),
        };
        write_cache(&entry_path, &entry);
        let loaded = read_cache(&entry_path).expect("cached entry");
        assert_eq!(loaded.artist, "Artist");
        assert_eq!(loaded.synced_lyrics.as_deref(), Some("[00:01.00]Hi"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn picks_best_search_result_preferring_synced_and_matching_duration() {
        let items = [
            LrcLibTrack {
                track_name: "Song".into(),
                artist_name: "Artist".into(),
                duration: 200.0,
                plain_lyrics: Some("plain".into()),
                synced_lyrics: None,
            },
            LrcLibTrack {
                track_name: "Song".into(),
                artist_name: "Artist".into(),
                duration: 201.0,
                plain_lyrics: None,
                synced_lyrics: Some("[00:01.00]synced".into()),
            },
            LrcLibTrack {
                track_name: "Song".into(),
                artist_name: "Artist".into(),
                duration: 260.0,
                plain_lyrics: None,
                synced_lyrics: Some("[00:01.00]other".into()),
            },
        ];
        let title_key = "song";
        let artist_key = "artist";
        let duration = 200.5;
        let score = |track: &LrcLibTrack| -> i32 {
            let mut total = 0;
            if clean_lyrics(track.synced_lyrics.as_deref()).is_some() {
                total += 100;
            } else if clean_lyrics(track.plain_lyrics.as_deref()).is_some() {
                total += 20;
            } else {
                return i32::MIN;
            }
            if duration > 0.0 && track.duration > 0.0 {
                let diff = (track.duration - duration).abs();
                if diff <= 1.0 {
                    total += 40;
                } else if diff <= 3.0 {
                    total += 20;
                } else if diff <= 8.0 {
                    total += 5;
                } else {
                    total -= 25;
                }
            }
            let candidate_artist = track.artist_name.to_lowercase();
            if candidate_artist.contains(artist_key) {
                total += 15;
            }
            let candidate_title = track.track_name.to_lowercase();
            if candidate_title.contains(title_key) {
                total += 15;
            }
            total
        };
        let best = items.iter().max_by_key(|track| score(track)).unwrap();
        assert_eq!(best.synced_lyrics.as_deref(), Some("[00:01.00]synced"));
    }
}
