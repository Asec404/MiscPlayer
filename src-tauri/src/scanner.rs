//! Recursive music folder scanner.
//!
//! Supported extensions: `.mp3`, `.flac`, `.ogg`, `.wav`, `.m4a`.
//! (The extension is only a filter for candidate files; the actual container
//! is detected from the content, so mislabelled files still play.)
//! Tags and embedded cover art are read with `lofty`; when a file cannot be
//! parsed at all it is skipped (and counted in `ScanResult::skipped`).
//!
//! The real container is detected from the file content rather than the
//! extension: music libraries often contain MP4/M4A files renamed to `.mp3`
//! (e.g. after downloading), and trusting the extension makes `lofty` fail.
//!
//! When tags are missing, the title and artist are derived from the file
//! name: YouTube download markers ("(youtube)", "_youtube", …) are stripped
//! and both "Title - Artist" and "Artist - Title" naming styles are handled.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use lofty::config::WriteOptions;
use lofty::file::TaggedFile;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::{Accessor, AudioFile, TagExt, TaggedFileExt};
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag};
use walkdir::WalkDir;

use crate::metadata;
use crate::models::Track;

/// Extensions (lowercase, without dot) the player understands.
const SUPPORTED_EXTENSIONS: [&str; 5] = ["mp3", "flac", "ogg", "wav", "m4a"];

/// Fallback artist shown when neither tags nor the file name give an artist.
const UNKNOWN_ARTIST: &str = "Неизвестный исполнитель";

/// Cover art larger than this is ignored to keep IPC payloads small.
pub(crate) const MAX_COVER_BYTES: usize = 4 * 1024 * 1024;

/// Separators used between artist and title in file names.
const NAME_SEPARATORS: [&str; 3] = [" - ", " – ", " — "];

/// Base names (lowercase, without extension) checked for a folder cover image,
/// in priority order.
const LOCAL_COVER_NAMES: [&str; 6] = ["cover", "folder", "front", "album", "artwork", "thumb"];
/// Image extensions accepted for folder covers.
const LOCAL_COVER_EXTENSIONS: [&str; 5] = ["jpg", "jpeg", "png", "webp", "bmp"];

/// Marker word left in file names by YouTube downloaders ("(youtube)", "_youtube").
const YOUTUBE_MARKER: &str = "youtube";

/// Returns `true` when `path` has a supported audio extension.
pub fn is_supported_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| SUPPORTED_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// One file parsed by `lofty`, before missing metadata is derived from the
/// file name.
struct ScannedTrack {
    track: Track,
    /// True when the title came from a real tag (not from the file name).
    title_from_tag: bool,
    /// True when the artist came from a real tag.
    artist_from_tag: bool,
    /// File name without extension (fallback source for title and artist).
    stem: String,
}

/// Scan `folder` recursively.
///
/// Returns the parsed tracks (sorted by artist, then title) and the number of
/// supported files that could not be parsed. When `cache_dir` is given, tracks
/// with missing album/cover are enriched through the online metadata lookup
/// (see [`crate::metadata::enrich_tracks`]).
pub fn scan_folder(folder: &Path, cache_dir: Option<&Path>) -> Result<(Vec<Track>, usize), String> {
    if !folder.is_dir() {
        return Err(format!("Папка не найдена: {}", folder.display()));
    }

    let mut scanned = Vec::new();
    let mut skipped = 0usize;
    let mut local_covers: HashMap<PathBuf, Option<String>> = HashMap::new();

    for entry in WalkDir::new(folder)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if !is_supported_audio(path) {
            continue;
        }
        match read_track(path) {
            Ok(mut item) => {
                // Embedded artwork wins; a cover/folder image next to the audio
                // files is used before falling back to the online lookup.
                if item.track.cover.is_none() {
                    if let Some(dir) = path.parent() {
                        item.track.cover = local_cover(dir, &mut local_covers);
                    }
                }
                scanned.push(item);
            }
            Err(err) => {
                skipped += 1;
                eprintln!("[scanner] skipping {:?}: {err}", path);
            }
        }
    }

    // Artist names that come from real tags ("Big Baby Tape", "kizaru", …).
    // They tell us which side of "A - B" in an untagged file name is the artist.
    let known_artists: HashSet<String> = scanned
        .iter()
        .filter(|item| item.artist_from_tag)
        .map(|item| artist_key(&item.track.artist))
        .collect();

    let mut tracks: Vec<Track> = scanned
        .into_iter()
        .map(|item| resolve_metadata(item, &known_artists))
        .collect();

    if let Some(cache_dir) = cache_dir {
        metadata::enrich_tracks(&mut tracks, cache_dir);
    }

    tracks.sort_by(|a, b| {
        a.artist
            .to_lowercase()
            .cmp(&b.artist.to_lowercase())
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            .then_with(|| a.file_name.cmp(&b.file_name))
    });

    Ok((tracks, skipped))
}

/// Parse `path` by sniffing its actual container from the file content
/// (`Probe::guess_file_type`), ignoring a misleading extension.
fn parse_audio(path: &Path) -> Result<TaggedFile, lofty::error::FileParseError> {
    Probe::open(path)?.guess_file_type()?.read()
}

/// Read one file and build a [`ScannedTrack`]. Fails only when `lofty` cannot
/// parse it. Missing title/artist are left empty here and filled in by
/// [`resolve_metadata`] once all tagged artists of the folder are known.
fn read_track(path: &Path) -> Result<ScannedTrack, String> {
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .ok_or_else(|| "файл без имени".to_string())?;
    let stem = path
        .file_stem()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| file_name.clone());

    let tagged = parse_audio(path).map_err(|err| err.to_string())?;
    let duration = tagged.properties().duration().as_secs_f64();

    // Prefer the primary tag of the container, fall back to the first tag found.
    let tag: Option<&Tag> = tagged.primary_tag().or_else(|| tagged.first_tag());

    let (tag_title, tag_artist, album, cover) = match tag {
        Some(tag) => (
            clean_optional(tag.title()),
            clean_optional(tag.artist()),
            clean_optional(tag.album()).unwrap_or_default(),
            extract_cover(tag),
        ),
        None => (None, None, String::new(), None),
    };
    let (replay_gain, replay_peak) = match tag {
        Some(tag) => (
            tag.get_string(ItemKey::ReplayGainTrackGain)
                .and_then(parse_gain_db)
                .or_else(|| {
                    tag.get_string(ItemKey::ReplayGainAlbumGain)
                        .and_then(parse_gain_db)
                }),
            tag.get_string(ItemKey::ReplayGainTrackPeak)
                .and_then(parse_peak)
                .or_else(|| {
                    tag.get_string(ItemKey::ReplayGainAlbumPeak)
                        .and_then(parse_peak)
                }),
        ),
        None => (None, None),
    };

    let title_from_tag = tag_title.is_some();
    let artist_from_tag = tag_artist.is_some();

    let path_string = path.to_string_lossy().to_string();
    let track = Track {
        id: path_string.clone(),
        path: path_string,
        file_name,
        title: tag_title.unwrap_or_default(),
        artist: tag_artist.unwrap_or_default(),
        album,
        duration,
        cover,
        replay_gain,
        replay_peak,
    };

    Ok(ScannedTrack {
        track,
        title_from_tag,
        artist_from_tag,
        stem,
    })
}

/// Fill missing title/artist from the file name and clean YouTube noise.
fn resolve_metadata(item: ScannedTrack, known_artists: &HashSet<String>) -> Track {
    let ScannedTrack {
        mut track,
        title_from_tag,
        artist_from_tag,
        stem,
    } = item;

    // Only touch the file name when at least one field is missing.
    let (file_title, file_artist) = if !title_from_tag || !artist_from_tag {
        parse_file_stem(&stem, known_artists)
    } else {
        (String::new(), None)
    };

    if title_from_tag {
        track.title = strip_youtube_markers(&track.title);
    } else {
        track.title = file_title;
    }
    if track.title.is_empty() {
        track.title = clean_file_stem(&stem);
    }

    if !artist_from_tag {
        track.artist = file_artist.unwrap_or_else(|| UNKNOWN_ARTIST.to_string());
    }

    track
}

/// Turn an optional tag string into a trimmed, non-empty `String`.
fn clean_optional(value: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// Parse a ReplayGain gain string such as `"-6.50 dB"` into decibels.
/// Absurd values outside ±40 dB are ignored so a broken tag cannot blow up
/// the volume.
fn parse_gain_db(raw: &str) -> Option<f64> {
    let token = raw.split_whitespace().next()?;
    let value: f64 = token.parse().ok()?;
    (value.is_finite() && (-40.0..=40.0).contains(&value)).then_some(value)
}

/// Parse a ReplayGain peak string such as `"0.987654"` into a linear factor.
fn parse_peak(raw: &str) -> Option<f64> {
    let token = raw.split_whitespace().next()?;
    let value: f64 = token.parse().ok()?;
    (value.is_finite() && value > 0.0 && value <= 10.0).then_some(value)
}

/* --------------------------------------------------------------------------
File-name heuristics (used when tags are missing)
-------------------------------------------------------------------------- */

/// Normalised form of an artist name for case/whitespace-insensitive matching.
fn artist_key(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// `true` for bracketed YouTube markers: "(youtube)", "[YouTube Music]", etc.
fn is_youtube_label(inner: &str) -> bool {
    let label = inner.trim().trim_start_matches('-').trim().to_lowercase();
    label == YOUTUBE_MARKER || label == "youtube music"
}

/// Remove trailing YouTube download markers from a title or file stem:
/// "Song (youtube)", "Song [youtube]", "Song - youtube", "Artist_youtube".
fn strip_youtube_markers(input: &str) -> String {
    let mut text = input.trim().to_string();
    loop {
        let previous = text.clone();
        let trimmed = text.trim_end();

        // Bracketed marker at the end: "(youtube)", "[youtube music]".
        if trimmed.ends_with(')') || trimmed.ends_with(']') {
            if let Some(open) = trimmed.rfind(['(', '[']) {
                let inner = &trimmed[open + 1..trimmed.len() - 1];
                if is_youtube_label(inner) {
                    text = trimmed[..open].trim_end().to_string();
                }
            }
        }

        // Bare trailing marker word: "... - youtube", "..._youtube", "... youtube".
        if text.len() > YOUTUBE_MARKER.len() {
            let cut_at = text.len() - YOUTUBE_MARKER.len();
            if text.is_char_boundary(cut_at) && text[cut_at..].eq_ignore_ascii_case(YOUTUBE_MARKER)
            {
                let before = &text[..cut_at];
                let trimmed_before = before.trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, '-' | '_' | '–' | '—')
                });
                if trimmed_before.len() < before.len() && !trimmed_before.is_empty() {
                    text = trimmed_before.trim_end().to_string();
                }
            }
        }

        if text == previous {
            break;
        }
    }
    text
}

/// Turn a file stem into readable fallback text: drop YouTube markers, use
/// spaces instead of underscores and collapse repeated whitespace.
fn clean_file_stem(stem: &str) -> String {
    strip_youtube_markers(stem)
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Byte ranges `(start, end)` of every " - " / " – " / " — " separator.
fn split_points(text: &str) -> Vec<(usize, usize)> {
    let mut points = Vec::new();
    for (index, _) in text.char_indices() {
        for separator in NAME_SEPARATORS {
            if text[index..].starts_with(separator) {
                points.push((index, index + separator.len()));
            }
        }
    }
    points
}

/// Trim both sides of a split point inside `text`.
fn split_at_point(text: &str, start: usize, end: usize) -> (&str, &str) {
    (text[..start].trim(), text[end..].trim())
}

/// Split a file stem into `(title, artist)`.
///
/// Untagged downloads use both conventions:
///   "Title - Artist" (YouTube: "COLLECTOR - Big Baby Tape (youtube)")
///   "Artist - Title" (e.g. "Big Baby Tape - Lo Siento")
/// A side that matches an artist already known from real tags wins; otherwise
/// the YouTube convention "Title - Artist" is assumed.
fn parse_file_stem(stem: &str, known_artists: &HashSet<String>) -> (String, Option<String>) {
    let cleaned = clean_file_stem(stem);
    let points = split_points(&cleaned);

    // "Artist - Title": known artist on the left. The first match keeps the
    // longest title, e.g. "Artist - Song - Part 2".
    for &(start, end) in &points {
        let (left, right) = split_at_point(&cleaned, start, end);
        if !left.is_empty() && !right.is_empty() && known_artists.contains(&artist_key(left)) {
            return (right.to_string(), Some(left.to_string()));
        }
    }

    // "Title - Artist": known artist on the right. The last match keeps the
    // longest title, e.g. "Song - Part 2 - Artist".
    for &(start, end) in points.iter().rev() {
        let (left, right) = split_at_point(&cleaned, start, end);
        if !left.is_empty() && !right.is_empty() && known_artists.contains(&artist_key(right)) {
            return (left.to_string(), Some(right.to_string()));
        }
    }

    // Unknown artist: YouTube names files "Title - Artist", so the text after
    // the last separator is treated as the artist.
    if let Some(&(start, end)) = points.last() {
        let (left, right) = split_at_point(&cleaned, start, end);
        if !left.is_empty() && !right.is_empty() {
            return (left.to_string(), Some(right.to_string()));
        }
    }

    // No dash at all: handle underscore names like
    // "Общество_Мертвых_Поэтов_Villian_youtube" where the trailing word is
    // written in a different script than the rest.
    if points.is_empty() {
        if let Some((title, artist)) = split_script_artist(stem) {
            return (title, Some(artist));
        }
    }

    (cleaned, None)
}

fn has_latin(text: &str) -> bool {
    text.chars().any(|c| c.is_ascii_alphabetic())
}

fn has_cyrillic(text: &str) -> bool {
    text.chars().any(|c| matches!(c, '\u{0400}'..='\u{04FF}'))
}

/// Split an underscore-separated name whose last word is in a different script
/// than the rest: "Общество_Мертвых_Поэтов_Villian_youtube"
/// → `("Общество Мертвых Поэтов", "Villian")`. Returns `None` when the name is
/// not clearly of that shape (e.g. all-Latin "Track_Name_Artist").
fn split_script_artist(stem: &str) -> Option<(String, String)> {
    let without_marker = strip_youtube_markers(stem);
    let segments: Vec<&str> = without_marker
        .split('_')
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .collect();
    let (last, head) = segments.split_last()?;
    if head.is_empty() || last.split_whitespace().count() != 1 {
        return None;
    }

    let head_text = head.join(" ");
    let last_is_latin = has_latin(last) && !has_cyrillic(last);
    let head_is_cyrillic = has_cyrillic(&head_text) && !has_latin(&head_text);
    if !(last_is_latin && head_is_cyrillic) {
        return None;
    }

    let title = head_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let artist = last
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_string();
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    Some((title, artist))
}

/// Encode the first embedded picture as a base64 data URI.
fn extract_cover(tag: &Tag) -> Option<String> {
    let picture = tag.pictures().first()?;
    let data = picture.data();
    if data.is_empty() || data.len() > MAX_COVER_BYTES {
        return None;
    }
    let mime = picture
        .mime_type()
        .map(|mime| mime.as_str())
        .filter(|mime| mime.starts_with("image/"))
        .unwrap_or("image/jpeg");
    let encoded = base64::engine::general_purpose::STANDARD.encode(data);
    Some(format!("data:{mime};base64,{encoded}"))
}

/// Write title/artist/album and (optionally) a new front cover into the file's
/// primary tag and persist it. Empty artist/album remove the corresponding tag;
/// an empty title is rejected.
pub fn write_tags(
    path: &Path,
    title: &str,
    artist: &str,
    album: &str,
    cover: Option<(Vec<u8>, &str)>,
) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("Название не может быть пустым".to_string());
    }
    let artist = artist.trim();
    let album = album.trim();

    let mut tagged =
        parse_audio(path).map_err(|err| format!("Не удалось прочитать файл: {err}"))?;
    if tagged.primary_tag().is_none() {
        let tag_type = tagged.primary_tag_type();
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = if let Some(tag) = tagged.primary_tag_mut() {
        tag
    } else if let Some(tag) = tagged.first_tag_mut() {
        tag
    } else {
        return Err("Формат файла не поддерживает теги".to_string());
    };

    tag.set_title(title.to_string());
    if artist.is_empty() {
        tag.remove_artist();
    } else {
        tag.set_artist(artist.to_string());
    }
    if album.is_empty() {
        tag.remove_album();
    } else {
        tag.set_album(album.to_string());
    }

    if let Some((bytes, mime)) = cover {
        let mime_type = match mime {
            "image/jpeg" => MimeType::Jpeg,
            "image/png" => MimeType::Png,
            other => MimeType::Unknown(other.to_string()),
        };
        // Replace every existing picture so the new cover is always the first
        // one `extract_cover` returns (MP4 stores pictures as `Other`).
        while tag.picture_count() > 0 {
            tag.remove_picture(0);
        }
        tag.push_picture(
            Picture::unchecked(bytes)
                .pic_type(PictureType::CoverFront)
                .mime_type(mime_type)
                .build(),
        );
    }

    tag.save_to_path(path, WriteOptions::default())
        .map_err(|err| format!("Не удалось сохранить теги: {err}"))?;
    Ok(())
}

/// Re-read a single audio file after its tags were edited, applying the same
/// fallbacks as a full scan (embedded cover, local folder cover, file name).
pub fn read_track_file(path: &Path) -> Result<Track, String> {
    let mut item = read_track(path)?;
    if item.track.cover.is_none() {
        if let Some(dir) = path.parent() {
            item.track.cover = read_local_cover(dir);
        }
    }
    Ok(resolve_metadata(item, &HashSet::new()))
}

/// Look up `cover.jpg` / `folder.png` / `front.*` etc. in `dir` and return it
/// as a data URI. Results (including misses) are cached per directory so a
/// folder with many tracks reads the filesystem only once.
fn local_cover(dir: &Path, cache: &mut HashMap<PathBuf, Option<String>>) -> Option<String> {
    if let Some(cached) = cache.get(dir) {
        return cached.clone();
    }

    let cover = read_local_cover(dir);
    cache.insert(dir.to_path_buf(), cover.clone());
    cover
}

fn read_local_cover(dir: &Path) -> Option<String> {
    let entries = std::fs::read_dir(dir).ok()?;
    // Lowercase file name -> real path, so Cover.JPG / COVER.jpg both match.
    let mut files: HashMap<String, PathBuf> = HashMap::new();
    for entry in entries.filter_map(Result::ok) {
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        files.entry(name).or_insert_with(|| entry.path());
    }

    for base in LOCAL_COVER_NAMES {
        for ext in LOCAL_COVER_EXTENSIONS {
            let candidate = format!("{base}.{ext}");
            let Some(path) = files.get(&candidate) else {
                continue;
            };
            let Ok(bytes) = std::fs::read(path) else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > MAX_COVER_BYTES {
                continue;
            }
            let Some(mime) = image_mime(&bytes) else {
                continue;
            };
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            return Some(format!("data:{mime};base64,{encoded}"));
        }
    }
    None
}

/// Sniff the MIME type of a local cover image from its magic bytes.
pub(crate) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else if bytes.starts_with(b"GIF8") {
        Some("image/gif")
    } else {
        None
    }
}

/* --------------------------------------------------------------------------
Unit tests for the file-name heuristics
-------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    fn known(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| artist_key(name)).collect()
    }

    #[test]
    fn strips_youtube_markers() {
        assert_eq!(
            strip_youtube_markers("COLLECTOR - Big Baby Tape (youtube)"),
            "COLLECTOR - Big Baby Tape"
        );
        assert_eq!(strip_youtube_markers("Song [YouTube]"), "Song");
        assert_eq!(strip_youtube_markers("Song - youtube"), "Song");
        assert_eq!(strip_youtube_markers("Artist_youtube"), "Artist");
        assert_eq!(
            strip_youtube_markers("Song (youtube music) (youtube)"),
            "Song"
        );
        assert_eq!(strip_youtube_markers("Plain title"), "Plain title");
    }

    #[test]
    fn cleans_file_stems() {
        assert_eq!(
            clean_file_stem("Общество_Мертвых_Поэтов_Villian_youtube"),
            "Общество Мертвых Поэтов Villian"
        );
        assert_eq!(
            clean_file_stem("Big Baby Tape - Passengers   Pilots"),
            "Big Baby Tape - Passengers Pilots"
        );
    }

    #[test]
    fn splits_title_artist_for_youtube_names() {
        let set = known(&["Big Baby Tape", "kizaru"]);
        assert_eq!(
            parse_file_stem("4x4 - Big Baby Tape (youtube)", &set),
            ("4x4".to_string(), Some("Big Baby Tape".to_string()))
        );
        assert_eq!(
            parse_file_stem("Brigada (Prod. DJ Tape) - Big Baby Tape (youtube)", &set),
            (
                "Brigada (Prod. DJ Tape)".to_string(),
                Some("Big Baby Tape".to_string())
            )
        );
        assert_eq!(
            parse_file_stem("99 Problems - kizaru (youtube)", &set),
            ("99 Problems".to_string(), Some("kizaru".to_string()))
        );
        assert_eq!(
            parse_file_stem("8 миля - madk1d (youtube)", &set),
            ("8 миля".to_string(), Some("madk1d".to_string()))
        );
    }

    #[test]
    fn splits_artist_title_when_artist_is_known() {
        let set = known(&["Big Baby Tape", "kizaru"]);
        assert_eq!(
            parse_file_stem("Big Baby Tape - Lo Siento", &set),
            ("Lo Siento".to_string(), Some("Big Baby Tape".to_string()))
        );
        assert_eq!(
            parse_file_stem("Big Baby Tape - Surname (Prod. DJ Tape   Aarne)", &set),
            (
                "Surname (Prod. DJ Tape Aarne)".to_string(),
                Some("Big Baby Tape".to_string())
            )
        );
    }

    #[test]
    fn keeps_unknown_artist_when_name_has_no_separator() {
        let set = known(&["Big Baby Tape"]);
        assert_eq!(
            parse_file_stem("2TNTTwbcE3D5L2YXus2Hsc", &set),
            ("2TNTTwbcE3D5L2YXus2Hsc".to_string(), None)
        );
        assert_eq!(
            parse_file_stem("Track_Name_Artist", &set),
            ("Track Name Artist".to_string(), None)
        );
    }

    #[test]
    fn splits_underscore_name_with_trailing_latin_artist() {
        let set = known(&[]);
        assert_eq!(
            parse_file_stem("Общество_Мертвых_Поэтов_Villian_youtube", &set),
            (
                "Общество Мертвых Поэтов".to_string(),
                Some("Villian".to_string())
            )
        );
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "miscplayer-cover-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn finds_local_folder_cover_and_caches_the_result() {
        let dir = temp_dir("found");
        let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46];
        std::fs::write(dir.join("Cover.JPG"), jpeg).unwrap();

        let mut cache = HashMap::new();
        let uri = local_cover(&dir, &mut cache).expect("cover.jpg should be found");
        assert!(uri.starts_with("data:image/jpeg;base64,"));
        assert!(cache.contains_key(&dir));

        // A second lookup is served from the cache even after the file is gone.
        std::fs::remove_file(dir.join("Cover.JPG")).unwrap();
        assert_eq!(local_cover(&dir, &mut cache).as_deref(), Some(uri.as_str()));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn ignores_non_image_and_missing_folder_covers() {
        let dir = temp_dir("missing");
        std::fs::write(dir.join("cover.jpg"), b"not really an image").unwrap();
        let mut cache = HashMap::new();
        assert!(local_cover(&dir, &mut cache).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parses_replaygain_tags() {
        assert_eq!(parse_gain_db("-6.50 dB"), Some(-6.5));
        assert_eq!(parse_gain_db("+3.2 dB"), Some(3.2));
        assert_eq!(parse_gain_db("0.00"), Some(0.0));
        assert_eq!(parse_gain_db("not a number"), None);
        assert_eq!(parse_gain_db("999 dB"), None);
        assert_eq!(parse_peak("0.987654"), Some(0.987654));
        assert_eq!(parse_peak("0"), None);
        assert_eq!(parse_peak("-1"), None);
        assert_eq!(parse_peak("abc"), None);
    }
}
