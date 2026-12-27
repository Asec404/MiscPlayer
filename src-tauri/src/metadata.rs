//! Online metadata enrichment via the public Deezer API.
//!
//! Many music libraries (especially files downloaded from YouTube) have no
//! embedded cover art or album tag. For those tracks the scanner asks Deezer
//! for a matching release and fills the missing fields:
//!
//! * the album title, and
//! * the cover art (downloaded as JPEG and inlined as a data URI).
//!
//! Real tags always win: only empty `album` / missing `cover` fields are filled.
//! Responses are cached in `<app_data_dir>/metadata-cache.json` with cover
//! images in `<app_data_dir>/covers/`, so rescans and offline launches stay
//! fast and do not depend on the network.
//!
//! Matching is deliberately strict: the candidate's artist must match the
//! track artist and its title must match (ignoring case, punctuation and
//! `(Prod. …)` / `(feat. …)` suffixes). If the direct search fails, the module
//! falls back to checking albums already known in the library (for example
//! `BANDANA I`), which catches tracks Deezer does not return in search.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use ureq::config::Config;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::Agent;

use crate::models::Track;

/// Fallback artist name that must never be sent to the online search.
const UNKNOWN_ARTIST: &str = "Неизвестный исполнитель";

/// Metadata cache file inside the app data directory.
const CACHE_FILE: &str = "metadata-cache.json";
/// Sub-directory with cached cover images.
const COVERS_DIR: &str = "covers";
/// Maximum accepted cover size (protects IPC payloads and the cache).
const MAX_COVER_BYTES: usize = 2 * 1024 * 1024;
/// Number of Deezer results requested per track search.
const MAX_SEARCH_RESULTS: usize = 10;
/// Parallel workers used for network lookups.
const WORKERS: usize = 6;
/// Consecutive failed requests after which the network is considered down.
const FAILURE_LIMIT: usize = 4;
/// Total and connect timeouts for a single HTTP request.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);

/// Cached enrichment for one track (keyed by the track id / absolute path).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct CacheEntry {
    /// Artist the entry was resolved for (cache is invalidated when it changes).
    #[serde(default)]
    artist: String,
    /// Title the entry was resolved for.
    #[serde(default)]
    title: String,
    /// Album title reported by Deezer (empty when nothing matched).
    #[serde(default)]
    album: String,
    /// File name inside `covers/` (absent when no cover was found).
    #[serde(default)]
    cover: Option<String>,
    /// True once the API gave a definitive answer (even "not found"), so the
    /// track is not queried again on every scan.
    #[serde(default)]
    searched: bool,
}

/// Result of a single network lookup.
struct OnlineMatch {
    album: String,
    cover_url: Option<String>,
}

/// Outcome of enriching one track.
enum Outcome {
    Found {
        album: String,
        cover: Option<Vec<u8>>,
    },
    NotFound,
    Failed,
}

/* --------------------------------------------------------------------------
Public entry point
-------------------------------------------------------------------------- */

/// Fill missing albums and covers for `tracks` using Deezer + the disk cache.
///
/// Never fails: network errors simply leave the affected tracks untouched and
/// are not cached, so the next scan retries them.
pub fn enrich_tracks(tracks: &mut [Track], cache_dir: &Path) {
    if tracks.is_empty() {
        return;
    }

    let covers_dir = cache_dir.join(COVERS_DIR);
    let _ = fs::create_dir_all(&covers_dir);
    let cache_path = cache_dir.join(CACHE_FILE);
    let mut cache = load_cache(&cache_path);
    let mut dirty = false;

    // 1. Apply cached results and invalidate stale / incomplete entries.
    for track in tracks.iter_mut() {
        let Some(entry) = cache.get(&track.id).cloned() else {
            continue;
        };
        if entry.artist != track.artist || entry.title != track.title {
            cache.remove(&track.id);
            dirty = true;
            continue;
        }
        let had_cover = track.cover.is_some();
        apply_cached(track, &entry, &covers_dir);
        // The cache expected a cover file that is gone: look it up again.
        if entry.cover.is_some() && !had_cover && track.cover.is_none() {
            cache.remove(&track.id);
            dirty = true;
        }
    }

    // 2. Collect tracks that still need a network lookup.
    let mut pending: Vec<usize> = Vec::new();
    for (index, track) in tracks.iter().enumerate() {
        if !track.album.trim().is_empty() && track.cover.is_some() {
            continue;
        }
        let artist = track.artist.trim();
        let title = track.title.trim();
        if artist.is_empty() || title.is_empty() || artist == UNKNOWN_ARTIST {
            continue;
        }
        if let Some(entry) = cache.get(&track.id) {
            if entry.artist == track.artist && entry.title == track.title && entry.searched {
                continue;
            }
        }
        pending.push(index);
    }

    if pending.is_empty() {
        if dirty {
            save_cache(&cache_path, &cache);
        }
        return;
    }

    // Album titles already known in the library (tags + cached results) help
    // the fallback lookup for tracks missing from Deezer's search results.
    let known_albums: HashSet<String> = tracks
        .iter()
        .map(|track| normalize(&track.album))
        .filter(|album| !album.is_empty())
        .collect();

    let agent = build_agent();
    let network_down = AtomicBool::new(false);
    let fail_streak = AtomicUsize::new(0);
    let next = AtomicUsize::new(0);
    let outcomes: Mutex<Vec<(usize, Outcome)>> = Mutex::new(Vec::new());
    let workers = WORKERS.min(pending.len());

    std::thread::scope(|scope| {
        let tracks_ref: &[Track] = &*tracks;
        for _ in 0..workers {
            let agent = agent.clone();
            let pending = &pending;
            let known_albums = &known_albums;
            let network_down = &network_down;
            let fail_streak = &fail_streak;
            let next = &next;
            let outcomes = &outcomes;
            scope.spawn(move || loop {
                let position = next.fetch_add(1, Ordering::Relaxed);
                if position >= pending.len() {
                    break;
                }
                if network_down.load(Ordering::Relaxed) {
                    continue;
                }
                let index = pending[position];
                let track = &tracks_ref[index];
                let need_cover = track.cover.is_none();
                let outcome = fetch_track(&agent, track, known_albums, need_cover);
                match &outcome {
                    Outcome::Failed => {
                        let streak = fail_streak.fetch_add(1, Ordering::Relaxed) + 1;
                        if streak >= FAILURE_LIMIT {
                            network_down.store(true, Ordering::Relaxed);
                        }
                    }
                    _ => fail_streak.store(0, Ordering::Relaxed),
                }
                if let Ok(mut list) = outcomes.lock() {
                    list.push((index, outcome));
                }
            });
        }
    });

    // 3. Apply the results and update the cache.
    let outcomes = outcomes.into_inner().unwrap_or_default();
    for (index, outcome) in outcomes {
        let track = &mut tracks[index];
        match outcome {
            Outcome::Found { album, cover } => {
                if track.album.trim().is_empty() && !album.trim().is_empty() {
                    track.album = album.clone();
                }
                let mut cover_file = None;
                if track.cover.is_none() {
                    if let Some(bytes) = cover {
                        if let Some(uri) = encode_cover(&bytes) {
                            let file = cover_file_name(&track.id);
                            if fs::write(covers_dir.join(&file), &bytes).is_ok() {
                                track.cover = Some(uri);
                                cover_file = Some(file);
                            }
                        }
                    }
                }
                cache.insert(
                    track.id.clone(),
                    CacheEntry {
                        artist: track.artist.clone(),
                        title: track.title.clone(),
                        album,
                        cover: cover_file,
                        searched: true,
                    },
                );
                dirty = true;
            }
            Outcome::NotFound => {
                cache.insert(
                    track.id.clone(),
                    CacheEntry {
                        artist: track.artist.clone(),
                        title: track.title.clone(),
                        album: String::new(),
                        cover: None,
                        searched: true,
                    },
                );
                dirty = true;
            }
            Outcome::Failed => {}
        }
    }

    if dirty {
        save_cache(&cache_path, &cache);
    }
}

/* --------------------------------------------------------------------------
Cache helpers
-------------------------------------------------------------------------- */

/// Drop the cached enrichment for `track_id`.
///
/// Called after the user edited the tags/cover manually so the next scan does
/// not reuse a stale Deezer result (and does not override manual values).
pub fn invalidate_cached_track(cache_dir: &Path, track_id: &str) {
    let cache_path = cache_dir.join(CACHE_FILE);
    let mut cache = load_cache(&cache_path);
    if cache.remove(track_id).is_some() {
        save_cache(&cache_path, &cache);
    }
}

fn load_cache(path: &Path) -> HashMap<String, CacheEntry> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_cache(path: &Path, cache: &HashMap<String, CacheEntry>) {
    if let Some(parent) = path.parent() {
        if let Err(err) = fs::create_dir_all(parent) {
            eprintln!("[metadata] cannot create cache dir {parent:?}: {err}");
            return;
        }
    }
    match serde_json::to_string(cache) {
        Ok(json) => {
            if let Err(err) = fs::write(path, json) {
                eprintln!("[metadata] cannot write cache {path:?}: {err}");
            }
        }
        Err(err) => eprintln!("[metadata] cannot serialise cache: {err}"),
    }
}

fn apply_cached(track: &mut Track, entry: &CacheEntry, covers_dir: &Path) {
    if track.album.trim().is_empty() && !entry.album.trim().is_empty() {
        track.album = entry.album.clone();
    }
    if track.cover.is_none() {
        if let Some(file) = entry.cover.as_deref() {
            if let Some(uri) = read_cover(&covers_dir.join(file)) {
                track.cover = Some(uri);
            }
        }
    }
}

fn read_cover(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    encode_cover(&bytes)
}

/// Encode image bytes as a `data:image/...;base64,...` URI, sniffing the MIME
/// type from the file signature (Deezer serves JPEG).
fn encode_cover(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_COVER_BYTES {
        return None;
    }
    let mime = if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        return None;
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{encoded}"))
}

/// Stable file name for a track's cached cover (FNV-1a 64-bit of the track id).
fn cover_file_name(id: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}.jpg")
}

/* --------------------------------------------------------------------------
HTTP / Deezer
-------------------------------------------------------------------------- */

fn build_agent() -> Agent {
    let config = Config::builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_global(Some(REQUEST_TIMEOUT))
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .user_agent("MiscPlayer/0.1")
        .build();
    config.new_agent()
}

fn get_json<T: DeserializeOwned>(agent: &Agent, url: &str) -> Result<T, String> {
    let mut response = agent.get(url).call().map_err(|err| err.to_string())?;
    let body = response
        .body_mut()
        .read_to_string()
        .map_err(|err| err.to_string())?;
    serde_json::from_str(&body).map_err(|err| err.to_string())
}

#[derive(Debug, Default, Deserialize)]
struct SearchResponse<T> {
    #[serde(default)]
    data: Vec<T>,
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerTrack {
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: Option<DeezerNamed>,
    #[serde(default)]
    album: Option<DeezerAlbum>,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerNamed {
    #[serde(default)]
    name: String,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerAlbum {
    #[serde(default)]
    title: String,
    #[serde(default)]
    cover_medium: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerArtist {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    name: String,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerArtistAlbum {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    cover_medium: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerAlbumDetail {
    #[serde(default)]
    title: String,
    #[serde(default)]
    cover_medium: Option<String>,
    #[serde(default)]
    tracks: Option<DeezerTrackList>,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerTrackList {
    #[serde(default)]
    data: Vec<DeezerSimpleTrack>,
}

#[derive(Debug, Default, Deserialize)]
struct DeezerSimpleTrack {
    #[serde(default)]
    title: String,
}

fn fetch_track(
    agent: &Agent,
    track: &Track,
    known_albums: &HashSet<String>,
    need_cover: bool,
) -> Outcome {
    let artist = track.artist.trim();
    let title = track.title.trim();
    if artist.is_empty() || title.is_empty() || artist == UNKNOWN_ARTIST {
        return Outcome::NotFound;
    }

    let base_title = strip_prod_suffix(title);
    let query_title = if base_title.trim().is_empty() {
        title
    } else {
        base_title.as_str()
    };
    let query = format!("{artist} {query_title}");
    let url = format!(
        "https://api.deezer.com/search?q={}&limit={MAX_SEARCH_RESULTS}",
        url_encode(&query)
    );
    let response: SearchResponse<DeezerTrack> = match get_json(agent, &url) {
        Ok(response) => response,
        Err(_) => return Outcome::Failed,
    };
    if response.error.is_some() && response.data.is_empty() {
        return Outcome::Failed;
    }

    let mut matched = pick_best_track(track, &response.data);
    if matched.is_none() {
        match album_fallback(agent, track, known_albums) {
            Ok(found) => matched = found,
            Err(_) => return Outcome::Failed,
        }
    }

    match matched {
        Some(found) => {
            let cover = if need_cover {
                found
                    .cover_url
                    .as_deref()
                    .and_then(|url| download_cover(agent, url))
            } else {
                None
            };
            Outcome::Found {
                album: found.album,
                cover,
            }
        }
        None => Outcome::NotFound,
    }
}

/// Pick the best Deezer search result for `track`, or `None` if no candidate
/// has both a matching artist and a matching title.
fn pick_best_track(track: &Track, candidates: &[DeezerTrack]) -> Option<OnlineMatch> {
    let mut best: Option<(u32, &DeezerTrack)> = None;
    let track_album_key = normalize(&track.album);

    for candidate in candidates {
        let candidate_artist = candidate
            .artist
            .as_ref()
            .map(|artist| artist.name.as_str())
            .unwrap_or("");
        let artist_points = artist_score(&track.artist, candidate_artist);
        if artist_points == 0 {
            continue;
        }
        let title_points = title_score(&track.title, &candidate.title);
        if title_points == 0 {
            continue;
        }

        let album_title = candidate
            .album
            .as_ref()
            .map(|album| album.title.as_str())
            .unwrap_or("");
        let cover_url = candidate
            .album
            .as_ref()
            .and_then(|album| album.cover_medium.as_deref())
            .filter(|url| !url.is_empty());

        let mut score = artist_points + title_points;
        if !album_title.trim().is_empty() {
            score += 2;
        }
        if cover_url.is_some() {
            score += 5;
        }
        let album_key = normalize(album_title);
        if !album_key.is_empty()
            && (album_key == normalize(&track.title)
                || (!track_album_key.is_empty() && album_key == track_album_key))
        {
            score += 10;
        }

        if best
            .map(|(best_score, _)| score > best_score)
            .unwrap_or(true)
        {
            best = Some((score, candidate));
        }
    }

    best.map(|(_, candidate)| OnlineMatch {
        album: candidate
            .album
            .as_ref()
            .map(|album| album.title.clone())
            .unwrap_or_default(),
        cover_url: candidate
            .album
            .as_ref()
            .and_then(|album| album.cover_medium.clone())
            .filter(|url| !url.is_empty()),
    })
}

/// Fallback for tracks Deezer search does not find: look through the artist's
/// albums whose titles are already known in the library and check whether the
/// track title appears in the album's track list.
fn album_fallback(
    agent: &Agent,
    track: &Track,
    known_albums: &HashSet<String>,
) -> Result<Option<OnlineMatch>, String> {
    let own_album_key = normalize(&track.album);

    let artist_url = format!(
        "https://api.deezer.com/search/artist?q={}&limit=5",
        url_encode(track.artist.trim())
    );
    let artist_response: SearchResponse<DeezerArtist> = get_json(agent, &artist_url)?;
    if artist_response.error.is_some() && artist_response.data.is_empty() {
        return Err("deezer artist search error".to_string());
    }
    let artist_key = normalize(&track.artist);
    let Some(artist) = artist_response
        .data
        .iter()
        .find(|artist| normalize(&artist.name) == artist_key && artist.id != 0)
    else {
        return Ok(None);
    };

    let albums_url = format!(
        "https://api.deezer.com/artist/{}/albums?limit=100",
        artist.id
    );
    let albums_response: SearchResponse<DeezerArtistAlbum> = get_json(agent, &albums_url)?;
    if albums_response.error.is_some() && albums_response.data.is_empty() {
        return Err("deezer albums error".to_string());
    }

    let mut matching: Vec<&DeezerArtistAlbum> = albums_response
        .data
        .iter()
        .filter(|album| {
            let key = normalize(&album.title);
            !key.is_empty() && (known_albums.contains(&key) || key == own_album_key)
        })
        .collect();
    // Check the track's own album tag first.
    if !own_album_key.is_empty() {
        matching.sort_by_key(|album| {
            if normalize(&album.title) == own_album_key {
                0
            } else {
                1
            }
        });
    }

    for album in matching.into_iter().take(6) {
        let detail_url = format!("https://api.deezer.com/album/{}", album.id);
        let detail: DeezerAlbumDetail = get_json(agent, &detail_url)?;
        let track_list = detail
            .tracks
            .as_ref()
            .map(|list| list.data.as_slice())
            .unwrap_or(&[]);
        let contains = track_list
            .iter()
            .any(|candidate| title_score(&track.title, &candidate.title) > 0);
        if contains {
            let album_title = if detail.title.trim().is_empty() {
                album.title.clone()
            } else {
                detail.title.clone()
            };
            let cover_url = detail
                .cover_medium
                .clone()
                .filter(|url| !url.is_empty())
                .or_else(|| album.cover_medium.clone().filter(|url| !url.is_empty()));
            return Ok(Some(OnlineMatch {
                album: album_title,
                cover_url,
            }));
        }
    }

    Ok(None)
}

fn download_cover(agent: &Agent, url: &str) -> Option<Vec<u8>> {
    let host = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?
        .split('/')
        .next()?;
    let allowed = host == "dzcdn.net"
        || host.ends_with(".dzcdn.net")
        || host == "deezer.com"
        || host.ends_with(".deezer.com");
    if !allowed {
        return None;
    }
    let mut response = agent.get(url).call().ok()?;
    let bytes = response.body_mut().read_to_vec().ok()?;
    if bytes.is_empty() || bytes.len() > MAX_COVER_BYTES {
        return None;
    }
    Some(bytes)
}

/* --------------------------------------------------------------------------
Text matching helpers
-------------------------------------------------------------------------- */

/// Lowercase, `ё` → `е`, punctuation collapsed to single spaces.
fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for raw in text.chars().flat_map(char::to_lowercase) {
        let ch = if raw == 'ё' { 'е' } else { raw };
        if ch.is_alphanumeric() {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(ch);
        } else {
            pending_space = true;
        }
    }
    out
}

/// Remove trailing `(Prod. …)` / `(feat. …)` / `[ft. …]` groups.
fn strip_prod_suffix(input: &str) -> String {
    let mut text = input.trim().to_string();
    loop {
        let trimmed = text.trim_end();
        if !trimmed.ends_with(')') && !trimmed.ends_with(']') {
            break;
        }
        let Some(open) = trimmed.rfind(['(', '[']) else {
            break;
        };
        let inner = &trimmed[open + 1..trimmed.len() - 1];
        let lower = inner.trim().to_lowercase();
        let is_prod = lower.starts_with("prod")
            || lower.starts_with("feat")
            || lower.starts_with("ft.")
            || lower.starts_with("ft ");
        if !is_prod {
            break;
        }
        let shorter = trimmed[..open].trim_end();
        if shorter.is_empty() {
            break;
        }
        text = shorter.to_string();
    }
    text
}

/// Remove every bracketed group: `"Song (Remix) [Live]"` → `"Song"`.
fn strip_all_brackets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut depth = 0usize;
    for ch in input.chars() {
        match ch {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn title_score(track_title: &str, candidate_title: &str) -> u32 {
    let a = normalize(track_title);
    let b = normalize(candidate_title);
    if a.is_empty() || b.is_empty() {
        return 0;
    }
    if a == b {
        return 100;
    }
    let a_base = normalize(&strip_prod_suffix(track_title));
    let b_base = normalize(&strip_prod_suffix(candidate_title));
    if !a_base.is_empty() && a_base == b_base {
        return 95;
    }
    let a_bare = normalize(&strip_all_brackets(track_title));
    let b_bare = normalize(&strip_all_brackets(candidate_title));
    if !a_bare.is_empty() && a_bare == b_bare {
        return 90;
    }
    if b.starts_with(&format!("{a} ")) {
        return 80;
    }
    if a.starts_with(&format!("{b} ")) {
        return 75;
    }
    0
}

fn artist_score(track_artist: &str, candidate_artist: &str) -> u32 {
    let a = normalize(track_artist);
    let b = normalize(candidate_artist);
    if a.is_empty() || b.is_empty() {
        return 0;
    }
    if a == b {
        return 100;
    }
    // Deezer lists collaborators as "Artist A & Artist B", "A feat. B", etc.
    let lower = candidate_artist.to_lowercase();
    let cleaned = lower
        .replace(" featuring ", ",")
        .replace(" feat. ", ",")
        .replace(" feat ", ",")
        .replace(" ft. ", ",")
        .replace(" ft ", ",");
    for part in cleaned.split([',', '&', '/', ';', '|', '+']) {
        if normalize(part) == a {
            return 85;
        }
    }
    0
}

/// Percent-encode a query string value (UTF-8).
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

/* --------------------------------------------------------------------------
Unit tests
-------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_text() {
        assert_eq!(normalize("  Big   Baby Tape! "), "big baby tape");
        assert_eq!(normalize("Ёлка — Прованс"), "елка прованс");
        assert_eq!(normalize("8 миля"), "8 миля");
    }

    #[test]
    fn strips_production_suffixes() {
        assert_eq!(
            strip_prod_suffix("Balaclava (Prod. DJ Tape & SergeLaConic)"),
            "Balaclava"
        );
        assert_eq!(
            strip_prod_suffix("Surname (Prod. DJ Tape Aarne)"),
            "Surname"
        );
        assert_eq!(strip_prod_suffix("Turbo (Majestic)"), "Turbo (Majestic)");
        assert_eq!(strip_prod_suffix("Plain"), "Plain");
    }

    #[test]
    fn matches_titles_strictly() {
        assert_eq!(title_score("Lo Siento", "Lo Siento"), 100);
        assert_eq!(title_score("Passengers Pilots", "Passengers & Pilots"), 100);
        assert_eq!(
            title_score(
                "Balaclava (Prod. DJ Tape & SergeLaConic)",
                "Balaclava (Prod. DJ Tape & Serge Laconic)"
            ),
            95
        );
        assert_eq!(title_score("Dirrt", "Dirty Bidness"), 0);
        assert_eq!(title_score("99 Problems", "Problem"), 0);
    }

    #[test]
    fn matches_artists_strictly() {
        assert_eq!(artist_score("Big Baby Tape", "Big Baby Tape"), 100);
        assert_eq!(artist_score("kizaru", "Kizaru"), 100);
        assert_eq!(artist_score("kizaru", "Big Baby Tape & kizaru"), 85);
        assert_eq!(artist_score("kizaru", "Ariana Grande"), 0);
        assert_eq!(artist_score("kizaru", "Kaizar"), 0);
    }

    #[test]
    fn picks_best_candidate() {
        let track = Track {
            id: "x".to_string(),
            path: "x".to_string(),
            file_name: "x".to_string(),
            title: "M11".to_string(),
            artist: "Big Baby Tape".to_string(),
            album: String::new(),
            duration: 0.0,
            cover: None,
            replay_gain: None,
            replay_peak: None,
        };
        let candidates = vec![
            DeezerTrack {
                title: "M11".to_string(),
                artist: Some(DeezerNamed {
                    name: "Big Baby Tape".to_string(),
                }),
                album: Some(DeezerAlbum {
                    title: "VARSKVA".to_string(),
                    cover_medium: Some("https://cdn-images.dzcdn.net/a.jpg".to_string()),
                }),
            },
            DeezerTrack {
                title: "M11".to_string(),
                artist: Some(DeezerNamed {
                    name: "Big Baby Tape".to_string(),
                }),
                album: Some(DeezerAlbum {
                    title: "M11".to_string(),
                    cover_medium: Some("https://cdn-images.dzcdn.net/b.jpg".to_string()),
                }),
            },
            DeezerTrack {
                title: "M11".to_string(),
                artist: Some(DeezerNamed {
                    name: "Somebody Else".to_string(),
                }),
                album: Some(DeezerAlbum {
                    title: "Other".to_string(),
                    cover_medium: None,
                }),
            },
        ];
        let best = pick_best_track(&track, &candidates).expect("match");
        assert_eq!(best.album, "M11");
        assert_eq!(
            best.cover_url.as_deref(),
            Some("https://cdn-images.dzcdn.net/b.jpg")
        );
    }

    #[test]
    fn cover_file_names_are_stable() {
        assert_eq!(
            cover_file_name("C:\\Music\\a.mp3"),
            cover_file_name("C:\\Music\\a.mp3")
        );
        assert_ne!(
            cover_file_name("C:\\Music\\a.mp3"),
            cover_file_name("C:\\Music\\b.mp3")
        );
    }
}
