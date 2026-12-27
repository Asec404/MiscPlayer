// MiscPlayer frontend controller.
//
// Owns application state (config, library, playback queue), wires DOM events
// to the AudioEngine / Visualizer / EqualizerUI modules and persists changes
// through the Tauri commands in api.js.

import { api, isTauri } from "./api.js";
import { AudioEngine, EQ_PRESETS } from "./engine.js";
import { EqualizerUI } from "./equalizer.js";
import { hydrateIcons } from "./icons.js";
import { attachSlider, setSlider } from "./slider.js";
import * as ui from "./ui.js";
import { clamp, debounce, formatTime, normalizeText, pluralRu, tracksLabel } from "./utils.js";
import { Visualizer } from "./visualizer.js";

const DEFAULT_CONFIG = {
  musicFolder: null,
  volume: 0.8,
  muted: false,
  lastTrack: null,
  position: 0,
  accent: "emerald",
  favorites: [],
  trackOrder: [],
  eqPreset: "Flat",
  eqBands: [0, 0, 0, 0, 0],
  repeat: "off",
  shuffle: false,
  alwaysOnTop: false,
  compact: false,
  compactWidth: 400,
  autoRefresh: true,
};

const REPEAT_ORDER = ["off", "all", "one"];
const ACCENTS = ["emerald", "violet", "amber", "ice"];
const COMPACT_MIN_WIDTH = 360;
const COMPACT_MAX_WIDTH = 720;
const SLEEP_FADE_MS = 4000;
const SLEEP_MODES = ["off", "15", "30", "60", "end"];

const state = {
  config: { ...DEFAULT_CONFIG, eqBands: [...DEFAULT_CONFIG.eqBands], trackOrder: [] },
  tracks: [],
  trackIndex: new Map(),
  favorites: new Set(),
  filter: "all",
  query: "",
  currentIndex: -1,
  isPlaying: false,
  isFullscreen: false,
  isMaximized: false,
  seeking: false,
  seekPreview: 0,
  folder: null,
  skipped: 0,
  loading: false,
  sleepFade: 1,
};

const audio = ui.els.audio;
const engine = new AudioEngine(audio);
const visualizer = new Visualizer(ui.els.visualizer, engine);

let eqUI = null;
let duration = 0; // duration of the loaded track, seconds
let pendingSeek = null; // position (seconds) to apply on `loadedmetadata`
let shuffleBag = [];
let lastPeriodicSave = 0;
let lastMediaDuration = 0;
let applyingCompact = false;
let settingsOpen = false;
let sleepTimer = null;
let autoRefreshRetry = 0;

/* ==========================================================================
   Config persistence
   ========================================================================== */

function configSnapshot() {
  state.config.favorites = [...state.favorites];
  state.config.eqBands = state.config.eqBands.map((value) =>
    Number(clamp(Number(value) || 0, -12, 12).toFixed(2)),
  );
  return {
    ...state.config,
    favorites: [...state.favorites],
    eqBands: [...state.config.eqBands],
    trackOrder: [...state.config.trackOrder],
  };
}

async function persistNow() {
  if (!isTauri) return;
  try {
    await api.saveConfig(configSnapshot());
  } catch (err) {
    console.error("save_config failed", err);
  }
}

const scheduleSave = debounce(() => {
  void persistNow();
}, 400);

function saveConfigSoon() {
  scheduleSave();
}

async function flushSave() {
  scheduleSave.cancel();
  await persistNow();
}

/* ==========================================================================
   Small helpers
   ========================================================================== */

function errorText(err) {
  if (typeof err === "string") return err;
  if (err && typeof err.message === "string") return err.message;
  return String(err);
}

function normalizeBands(values) {
  return Array.from({ length: 5 }, (_, index) => clamp(Number(values?.[index]) || 0, -12, 12));
}

function currentTrack() {
  return state.currentIndex >= 0 ? state.tracks[state.currentIndex] ?? null : null;
}

function currentId() {
  return currentTrack()?.id ?? null;
}

function effectiveDuration() {
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/* ==========================================================================
   OS media overlay (Windows SMTC)
   ========================================================================== */

/** Publish the current track's metadata (or a neutral "stopped" entry). */
function syncMediaMetadata(track) {
  if (!isTauri) return;
  const metadata = track
    ? {
        title: track.title || "Без названия",
        artist: track.artist || "",
        album: track.album || "",
        cover: track.cover || null,
        duration: effectiveDuration(),
      }
    : { title: "MiscPlayer", artist: "", album: "", cover: null, duration: 0 };
  lastMediaDuration = metadata.duration;
  api.updateMediaMetadata(metadata).catch((err) => {
    console.warn("update_media_metadata failed", err);
  });
}

/** Publish play/pause/stop state and the current timeline position. */
function syncMediaPlayback() {
  if (!isTauri) return;
  const track = currentTrack();
  let status = "stopped";
  if (track) status = state.isPlaying ? "playing" : "paused";
  const position = track
    ? state.seeking
      ? state.seekPreview
      : audio.currentTime || state.config.position || 0
    : 0;
  api.updateMediaPlayback(status, position).catch((err) => {
    console.warn("update_media_playback failed", err);
  });
}

/* ==========================================================================
   Library rendering
   ========================================================================== */

function getVisibleTracks() {
  const tokens = normalizeText(state.query).split(" ").filter(Boolean);
  const result = [];

  for (let index = 0; index < state.tracks.length; index++) {
    const track = state.tracks[index];
    if (state.filter === "favorites" && !state.favorites.has(track.id)) continue;
    if (tokens.length > 0) {
      const haystack = normalizeText(`${track.title} ${track.artist} ${track.album || ""}`);
      if (!tokens.every((token) => haystack.includes(token))) continue;
    }
    result.push({ track, index });
  }
  return result;
}

/** Drag-and-drop reordering is only allowed on the full library list. */
function canReorderTracks() {
  return state.filter === "all" && state.query.trim() === "";
}

/** Compare two strings the same way the Rust scanner does (lowercase, code-unit order). */
function compareText(a, b) {
  const left = String(a || "").toLowerCase();
  const right = String(b || "").toLowerCase();
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Default scanner order: artist, then title, then file name. */
function compareTracksAlphabetically(a, b) {
  return (
    compareText(a.artist, b.artist) ||
    compareText(a.title, b.title) ||
    compareText(a.fileName, b.fileName)
  );
}

function isAlphabeticalOrder() {
  for (let i = 1; i < state.tracks.length; i++) {
    if (compareTracksAlphabetically(state.tracks[i - 1], state.tracks[i]) > 0) return false;
  }
  return true;
}

function renderLibrary({ preserveScroll = false } = {}) {
  const scrollTop = ui.els.list.scrollTop;
  const visible = getVisibleTracks();

  ui.renderTrackList({
    visible,
    currentId: currentId(),
    isPlaying: state.isPlaying,
    favorites: state.favorites,
    reorderable: canReorderTracks(),
    empty: {
      loading: state.loading && state.tracks.length === 0,
      hasFolder: Boolean(state.folder),
      totalTracks: state.tracks.length,
      filter: state.filter,
      query: state.query.trim(),
      skipped: state.skipped,
    },
  });

  ui.setResetOrderVisible(state.tracks.length > 1 && !isAlphabeticalOrder());
  if (preserveScroll) ui.els.list.scrollTop = scrollTop;
  ui.updateCounts(state.tracks.length, state.favorites.size);
}

/**
 * Rebuild the id→index map after `state.tracks` was reordered in place, keep
 * the playing track selected at its new index, persist the order and redraw.
 */
function commitTrackOrder(previousId) {
  state.trackIndex = new Map(state.tracks.map((track, index) => [track.id, index]));
  state.currentIndex = previousId != null && state.trackIndex.has(previousId)
    ? state.trackIndex.get(previousId)
    : -1;
  shuffleBag = [];
  if (state.config.shuffle && state.currentIndex >= 0) refillShuffleBag(state.currentIndex);
  state.config.trackOrder = state.tracks.map((track) => track.id);
  renderLibrary({ preserveScroll: true });
  saveConfigSoon();
}

/** Move `dragId` before/after `targetId` in the playback queue. */
function moveTrack(dragId, targetId, after) {
  if (!canReorderTracks() || !dragId || !targetId || dragId === targetId) return;
  const from = state.trackIndex.get(dragId);
  const target = state.trackIndex.get(targetId);
  if (from == null || target == null) return;

  const previousId = currentId();
  const [moved] = state.tracks.splice(from, 1);
  let insertAt = target + (after ? 1 : 0);
  if (from < insertAt) insertAt -= 1;
  insertAt = clamp(insertAt, 0, state.tracks.length);
  state.tracks.splice(insertAt, 0, moved);
  commitTrackOrder(previousId);
}

/** Restore the default alphabetical order (artist, then title). */
function resetTrackOrder() {
  if (state.tracks.length < 2) return;
  const previousId = currentId();
  state.tracks = [...state.tracks].sort(compareTracksAlphabetically);
  commitTrackOrder(previousId);
  ui.showToast("Порядок треков сброшен по алфавиту", "info");
}

function updateLibraryChrome() {
  const totalDuration = state.tracks.reduce(
    (sum, track) => sum + (Number.isFinite(track.duration) ? track.duration : 0),
    0,
  );
  ui.updateLibraryInfo({
    folder: state.folder,
    count: state.tracks.length,
    totalDuration,
  });
}

function setLoading(loading) {
  state.loading = loading;
  ui.setLoading(loading, state.folder);
  if (state.tracks.length === 0) renderLibrary();
}

const scheduleSearchRender = debounce(() => {
  renderLibrary({ preserveScroll: false });
}, 110);

function clearSearch({ focus = true } = {}) {
  state.query = "";
  ui.els.searchInput.value = "";
  ui.setSearchClearVisible(false);
  scheduleSearchRender.cancel();
  renderLibrary({ preserveScroll: false });
  if (focus) {
    ui.els.searchInput.focus();
    ui.els.searchInput.select();
  }
}

function setFilter(filter) {
  const next = filter === "favorites" ? "favorites" : "all";
  if (state.filter === next) return;
  state.filter = next;
  ui.setFilterUI(next);
  renderLibrary({ preserveScroll: false });
  ui.els.list.scrollTop = 0;
}

/* ==========================================================================
   Audio graph settings: volume, equalizer, shuffle, repeat, accent
   ========================================================================== */

function setVolume(volume, { persist = true, unmute = true } = {}) {
  const next = clamp(Number.isFinite(volume) ? volume : 0, 0, 1);
  state.config.volume = next;
  if (unmute && next > 0) state.config.muted = false;
  engine.setVolume(next * state.sleepFade);
  engine.setMuted(state.config.muted);
  ui.updateVolumeUI(next, state.config.muted);
  if (persist) saveConfigSoon();
}

function changeVolume(delta) {
  setVolume(state.config.volume + delta);
}

function toggleMute() {
  state.config.muted = !state.config.muted;
  if (!state.config.muted && state.config.volume === 0) state.config.volume = 0.5;
  engine.setVolume(state.config.volume * state.sleepFade);
  engine.setMuted(state.config.muted);
  ui.updateVolumeUI(state.config.volume, state.config.muted);
  saveConfigSoon();
}

function applyEq(bands, preset, { persist = true } = {}) {
  const clean = normalizeBands(bands);
  const safePreset = preset === "custom" || EQ_PRESETS[preset] ? preset : "Flat";
  state.config.eqBands = clean;
  state.config.eqPreset = safePreset;
  engine.setBands(clean);
  eqUI?.setValues(clean, safePreset);
  if (persist) saveConfigSoon();
}

function toggleShuffle() {
  state.config.shuffle = !state.config.shuffle;
  shuffleBag = [];
  if (state.config.shuffle) refillShuffleBag(state.currentIndex);
  ui.updateShuffleUI(state.config.shuffle);
  saveConfigSoon();
}

function cycleRepeat() {
  const index = REPEAT_ORDER.indexOf(state.config.repeat);
  state.config.repeat = REPEAT_ORDER[(index + 1) % REPEAT_ORDER.length];
  ui.updateRepeatUI(state.config.repeat);
  saveConfigSoon();
}

function setAccent(accent) {
  if (!ACCENTS.includes(accent) || accent === state.config.accent) return;
  state.config.accent = accent;
  ui.updateAccentUI(accent);
  visualizer.setAccent(accent);
  saveConfigSoon();
}

function toggleFavorite(id) {
  if (!id || !state.trackIndex.has(id)) return;
  if (state.favorites.has(id)) state.favorites.delete(id);
  else state.favorites.add(id);
  state.config.favorites = [...state.favorites];
  renderLibrary({ preserveScroll: true });
  saveConfigSoon();
}

/* ==========================================================================
   Playback engine control
   ========================================================================== */

async function play() {
  if (state.tracks.length === 0) return;

  if (state.currentIndex < 0) {
    const startIndex = state.config.shuffle ? Math.floor(Math.random() * state.tracks.length) : 0;
    await loadTrack(startIndex, { autoplay: true, startAt: 0 });
    return;
  }

  try {
    await engine.resume();
    await audio.play();
  } catch (err) {
    if (err?.name === "AbortError") return;
    console.error("playback failed", err);
    ui.showToast(`Не удалось воспроизвести трек: ${errorText(err)}`, "error");
  }
}

async function togglePlay() {
  if (state.tracks.length === 0) return;
  if (state.currentIndex < 0) {
    await play();
    return;
  }
  if (audio.paused || audio.ended) {
    if (audio.ended) seekTo(0, { persist: false });
    await play();
  } else {
    audio.pause();
  }
}

async function loadTrack(index, { autoplay = false, startAt = 0 } = {}) {
  const track = state.tracks[index];
  if (!track) return;

  const same = audio.dataset.trackId === track.id && state.currentIndex === index;
  state.currentIndex = index;

  if (!same) {
    duration = Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0;
    pendingSeek = startAt > 0 ? startAt : null;
    state.seeking = false;
    state.isPlaying = false;
    state.config.position = startAt > 0 ? startAt : 0;

    audio.dataset.trackId = track.id;
    audio.src = api.convertFileSrc(track.path);
    audio.load();

    ui.updatePlayButtons(false);
    visualizer.setPlaying(false);
  } else if (startAt > 0) {
    seekTo(startAt, { persist: false });
  }

  state.config.lastTrack = track.id;
  if (!same) state.config.position = pendingSeek ?? 0;
  saveConfigSoon();

  ui.updateNowPlaying(track);
  ui.syncPlayingState(track.id, state.isPlaying);
  if (!same) ui.updateProgress(pendingSeek ?? 0, effectiveDuration());
  ui.revealCurrent(track.id);
  syncMediaMetadata(track);
  if (!autoplay) syncMediaPlayback();

  if (autoplay) await play();
}

function seekTo(seconds, { persist = true } = {}) {
  if (!currentTrack()) return;
  const target = clamp(Number.isFinite(seconds) ? seconds : 0, 0, effectiveDuration());
  if (audio.readyState === 0) {
    pendingSeek = target;
  } else {
    try {
      audio.currentTime = target;
    } catch {
      pendingSeek = target;
    }
  }
  state.config.position = target;
  if (!state.seeking) {
    ui.updateProgress(target, effectiveDuration());
    syncMediaPlayback();
  }
  if (persist) saveConfigSoon();
}

function seekBy(delta) {
  if (!currentTrack()) return;
  const base = state.seeking ? state.seekPreview : audio.currentTime || 0;
  seekTo(base + delta);
}

function refillShuffleBag(excludeIndex) {
  const bag = [];
  for (let i = 0; i < state.tracks.length; i++) {
    if (i !== excludeIndex) bag.push(i);
  }
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  shuffleBag = bag;
}

/** Pick the next track index, honouring shuffle and repeat-off at the end. */
function pickNextIndex({ auto = false } = {}) {
  const count = state.tracks.length;
  if (count === 0) return -1;
  if (state.currentIndex < 0) return state.config.shuffle ? Math.floor(Math.random() * count) : 0;

  if (state.config.shuffle) {
    shuffleBag = shuffleBag.filter((i) => i >= 0 && i < count && i !== state.currentIndex);
    if (shuffleBag.length === 0) {
      if (auto && state.config.repeat === "off") return -1;
      refillShuffleBag(state.currentIndex);
      if (shuffleBag.length === 0) return state.currentIndex;
    }
    return shuffleBag.pop();
  }

  const next = state.currentIndex + 1;
  if (next >= count) {
    if (auto && state.config.repeat === "off") return -1;
    return 0;
  }
  return next;
}

/** End of queue with repeat off: stop and rewind the last track. */
function finishPlaylist() {
  audio.pause();
  state.isPlaying = false;
  try {
    audio.currentTime = 0;
  } catch {
    /* ignore */
  }
  state.config.position = 0;
  ui.updatePlayButtons(false);
  ui.syncPlayingState(currentId(), false);
  ui.updateProgress(0, effectiveDuration());
  visualizer.setPlaying(false);
  syncMediaPlayback();
  saveConfigSoon();
}

async function nextTrack({ auto = false } = {}) {
  if (state.tracks.length === 0) return;

  // Repeat-one only intercepts natural track endings; a manual Next button
  // press always moves on to the next track.
  if (auto && state.config.repeat === "one" && state.currentIndex >= 0) {
    seekTo(0, { persist: false });
    await play();
    return;
  }

  const index = pickNextIndex({ auto });
  if (index < 0) {
    finishPlaylist();
    return;
  }
  await loadTrack(index, { autoplay: true, startAt: 0 });
}

async function prevTrack() {
  if (state.tracks.length === 0) return;
  if (state.currentIndex < 0) {
    await loadTrack(0, { autoplay: true, startAt: 0 });
    return;
  }

  // Like most players: restart the current track if we are more than 3s in.
  if ((audio.currentTime || 0) > 3) {
    seekTo(0);
    if (audio.paused) await play();
    return;
  }

  let index = state.currentIndex - 1;
  if (index < 0) index = state.config.repeat === "all" ? state.tracks.length - 1 : 0;
  if (index === state.currentIndex) {
    seekTo(0);
    if (audio.paused) await play();
    return;
  }
  await loadTrack(index, { autoplay: true, startAt: 0 });
}

async function handleRowActivate(index) {
  const track = state.tracks[index];
  if (!track) return;
  if (index === state.currentIndex && audio.dataset.trackId === track.id) {
    await togglePlay();
    return;
  }
  await loadTrack(index, { autoplay: true, startAt: 0 });
}

/* --------------------------------------------------------------------------
   <audio> element events
   -------------------------------------------------------------------------- */

function onLoadedMetadata() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;

  if (pendingSeek != null) {
    const target = clamp(pendingSeek, 0, Math.max(0, duration - 0.05));
    pendingSeek = null;
    if (target > 0) {
      try {
        audio.currentTime = target;
      } catch {
        /* ignore */
      }
    }
    state.config.position = target;
    if (!state.seeking) ui.updateProgress(target, duration);
  } else if (!state.seeking) {
    ui.updateProgress(audio.currentTime || 0, duration);
  }
  if (currentTrack() && lastMediaDuration <= 0) syncMediaMetadata(currentTrack());
}

function onDurationChange() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    duration = audio.duration;
    if (!state.seeking) ui.updateProgress(pendingSeek ?? audio.currentTime ?? 0, duration);
  }
}

function onTimeUpdate() {
  if (state.seeking || !currentTrack()) return;
  const position = audio.currentTime || 0;
  state.config.position = position;
  ui.updateProgress(position, effectiveDuration());

  const now = Date.now();
  if (state.isPlaying && now - lastPeriodicSave > 5000) {
    lastPeriodicSave = now;
    syncMediaPlayback();
    saveConfigSoon();
  }
}

function onPlay() {
  state.isPlaying = true;
  ui.updatePlayButtons(true);
  ui.syncPlayingState(currentId(), true);
  visualizer.setPlaying(true);
  syncMediaPlayback();
  saveConfigSoon();
}

function onPause() {
  state.isPlaying = false;
  ui.updatePlayButtons(false);
  ui.syncPlayingState(currentId(), false);
  visualizer.setPlaying(false);
  if (currentTrack()) {
    state.config.position = audio.currentTime || 0;
    saveConfigSoon();
  }
  syncMediaPlayback();
}

function onAudioError() {
  if (!audio.error || !audio.dataset.trackId) return;
  const track = currentTrack();
  ui.showToast(`Не удалось открыть файл${track ? ` «${track.title}»` : ""}`, "error");
  state.isPlaying = false;
  ui.updatePlayButtons(false);
  ui.syncPlayingState(currentId(), false);
  visualizer.setPlaying(false);
}

/* ==========================================================================
   Library loading / scanning
   ========================================================================== */

function resetPlaybackState({ clearSaved = true } = {}) {
  if (!audio.paused) audio.pause();
  audio.removeAttribute("src");
  audio.dataset.trackId = "";
  try {
    audio.load(); // release the previous file handle (e.g. before a rescan)
  } catch {
    /* ignore */
  }
  state.currentIndex = -1;
  duration = 0;
  pendingSeek = null;
  state.isPlaying = false;
  state.seeking = false;
  state.seekPreview = 0;

  ui.updateNowPlaying(null);
  ui.updatePlayButtons(false);
  ui.syncPlayingState(null, false);
  ui.updateProgress(0, 0);
  visualizer.setPlaying(false);
  syncMediaMetadata(null);
  syncMediaPlayback();

  if (clearSaved) {
    state.config.lastTrack = null;
    state.config.position = 0;
  }
}

/**
 * Apply a ScanResult.
 *  - `preservePlayback`: keep the current track playing if it is still present
 *    (used by "Обновить" and re-selecting the same folder).
 *  - `restoreSession`: put the saved `lastTrack` + `position` back into the
 *    player, paused, after a cold start.
 */
function applyScanResult(result, { preservePlayback = false, restoreSession = false } = {}) {
  const previousId = preservePlayback ? currentId() : null;
  const savedLastTrack = restoreSession ? state.config.lastTrack : null;
  const savedPosition = restoreSession ? Math.max(0, Number(state.config.position) || 0) : 0;

  state.folder = result.folder;
  state.tracks = Array.isArray(result.tracks) ? result.tracks : [];
  state.skipped = Number(result.skipped) || 0;
  state.config.musicFolder = result.folder;
  state.trackIndex = new Map(state.tracks.map((track, index) => [track.id, index]));
  // The backend already applied the saved track_order; mirror the resulting
  // order (including newly discovered tracks appended at the end).
  state.config.trackOrder = state.tracks.map((track) => track.id);

  // Favourites that no longer exist in the library are dropped.
  state.favorites = new Set([...state.favorites].filter((id) => state.trackIndex.has(id)));
  state.config.favorites = [...state.favorites];
  shuffleBag = [];

  if (previousId && state.trackIndex.has(previousId)) {
    state.currentIndex = state.trackIndex.get(previousId);
    ui.syncPlayingState(previousId, state.isPlaying);
  } else {
    resetPlaybackState({ clearSaved: true });
  }

  if (restoreSession) {
    if (savedLastTrack && state.trackIndex.has(savedLastTrack)) {
      void loadTrack(state.trackIndex.get(savedLastTrack), {
        autoplay: false,
        startAt: savedPosition,
      });
    } else {
      state.config.lastTrack = null;
      state.config.position = 0;
    }
  }

  renderLibrary({ preserveScroll: false });
  updateLibraryChrome();
  if (restoreSession) ui.revealCurrent(currentId());
  saveConfigSoon();
}

async function selectFolder() {
  if (state.loading) return;
  if (!isTauri) {
    ui.showToast("Запустите приложение через `cargo tauri dev`", "error");
    return;
  }

  setLoading(true);
  try {
    const result = await api.selectMusicFolder();
    if (!result) return; // dialog cancelled

    const sameFolder = state.folder === result.folder;
    applyScanResult(result, {
      preservePlayback: sameFolder && Boolean(currentId()),
      restoreSession: false,
    });

    if (result.tracks.length === 0) {
      ui.showToast("В выбранной папке не найдено поддерживаемых аудиофайлов", "info");
    } else if (result.skipped > 0) {
      ui.showToast(`Загружено: ${tracksLabel(result.tracks.length)}. Пропущено файлов: ${result.skipped}`, "info");
    }
  } catch (err) {
    console.error("select_music_folder failed", err);
    ui.showToast(`Не удалось выбрать папку: ${errorText(err)}`, "error");
  } finally {
    setLoading(false);
  }
}

async function refreshLibrary({ auto = false } = {}) {
  if (state.loading) return;
  const folder = state.config.musicFolder;
  if (!folder) {
    if (!auto) await selectFolder();
    return;
  }

  setLoading(true);
  try {
    const result = await api.scanFolder(folder);
    applyScanResult(result, { preservePlayback: true, restoreSession: false });
    if (auto) {
      ui.showToast(`Библиотека обновлена автоматически: ${tracksLabel(result.tracks.length)}`, "info");
    } else {
      ui.showToast(`Библиотека обновлена: ${tracksLabel(result.tracks.length)}`, "success");
    }
  } catch (err) {
    console.error("scan_folder failed", err);
    if (!auto) ui.showToast(`Не удалось обновить библиотеку: ${errorText(err)}`, "error");
  } finally {
    setLoading(false);
  }
}

const scheduleAutoRefresh = debounce(() => {
  void handleLibraryChanged();
}, 1200);

async function handleLibraryChanged() {
  if (!state.config.autoRefresh || !state.config.musicFolder) return;
  if (state.loading) {
    window.clearTimeout(autoRefreshRetry);
    autoRefreshRetry = window.setTimeout(() => void handleLibraryChanged(), 1500);
    return;
  }
  await refreshLibrary({ auto: true });
}

/**
 * Open a folder or an audio file passed on the command line, from a second
 * launch or via the "open-target" event. A file starts playing immediately.
 */
async function openTargetFromPath(path) {
  if (!isTauri || !path) return;
  if (state.loading) {
    window.setTimeout(() => void openTargetFromPath(path), 800);
    return;
  }

  setLoading(true);
  try {
    const result = await api.openTarget(path);
    const sameFolder = state.folder === result.folder;
    applyScanResult(result, {
      preservePlayback: sameFolder && Boolean(currentId()),
      restoreSession: false,
    });

    const targetId = result.targetTrackId;
    if (targetId && state.trackIndex.has(targetId)) {
      await loadTrack(state.trackIndex.get(targetId), { autoplay: true, startAt: 0 });
    } else if (result.tracks.length === 0) {
      ui.showToast("В выбранной папке не найдено поддерживаемых аудиофайлов", "info");
    } else if (result.skipped > 0) {
      ui.showToast(
        `Загружено: ${tracksLabel(result.tracks.length)}. Пропущено файлов: ${result.skipped}`,
        "info",
      );
    }
  } catch (err) {
    console.error("open_target failed", err);
    ui.showToast(`Не удалось открыть: ${errorText(err)}`, "error");
  } finally {
    setLoading(false);
  }
}

/* ==========================================================================
   Window actions
   ========================================================================== */

async function hideWindowToTray() {
  if (!isTauri) return;
  try {
    await api.hideToTray();
  } catch (err) {
    console.error("hide_to_tray failed", err);
  }
}

async function quitApplication() {
  await flushSave();
  try {
    await api.quitApp();
  } catch (err) {
    console.error("quit_app failed", err);
  }
}

async function togglePin() {
  const next = !state.config.alwaysOnTop;
  try {
    await api.setAlwaysOnTop(next);
    state.config.alwaysOnTop = next;
    ui.updatePinUI(next);
    saveConfigSoon();
  } catch (err) {
    ui.showToast(`Не удалось закрепить окно: ${errorText(err)}`, "error");
  }
}

async function setFullscreen(fullscreen) {
  const win = api.currentWindow();
  if (!win) return;
  try {
    await win.setFullscreen(fullscreen);
    state.isFullscreen = fullscreen;
    ui.updateFullscreenUI(fullscreen);
  } catch (err) {
    ui.showToast(`Не удалось переключить полноэкранный режим: ${errorText(err)}`, "error");
  }
}

async function toggleFullscreen() {
  const win = api.currentWindow();
  if (!win) return;
  let current = state.isFullscreen;
  try {
    current = await win.isFullscreen();
  } catch {
    /* fall back to the local flag */
  }
  await setFullscreen(!current);
}

async function syncMaximizeUI() {
  const win = api.currentWindow();
  if (!win) return;
  try {
    const maximized = await win.isMaximized();
    state.isMaximized = maximized;
    ui.updateMaximizeUI(maximized);
  } catch (err) {
    console.warn("isMaximized failed", err);
  }
}

async function toggleMaximize() {
  const win = api.currentWindow();
  if (!win || state.config.compact) return;
  try {
    await win.toggleMaximize();
    await syncMaximizeUI();
  } catch (err) {
    ui.showToast(`Не удалось развернуть окно: ${errorText(err)}`, "error");
  }
}

async function applyCompact(compact) {
  if (applyingCompact) return;
  applyingCompact = true;
  try {
    // Fullscreen and the compact mini player are mutually exclusive.
    if (compact && state.isFullscreen) await setFullscreen(false);
    if (compact) setSettingsOpen(false);
    const updated = await api.setCompactMode(compact);
    state.config.compact = Boolean(updated?.compact ?? compact);
    const width = Number(updated?.compactWidth);
    if (Number.isFinite(width)) {
      state.config.compactWidth = clamp(Math.round(width), COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH);
    }
    if (state.config.compact) setEqOpen(false);
    ui.updateCompactUI(state.config.compact);
    saveConfigSoon();
    void syncMaximizeUI();
    // The canvas becomes visible again after leaving compact mode.
    window.setTimeout(() => visualizer.refresh(), 80);
  } catch (err) {
    ui.showToast(`Не удалось переключить мини-режим: ${errorText(err)}`, "error");
  } finally {
    window.setTimeout(() => {
      applyingCompact = false;
    }, 300);
  }
}

/**
 * Remember the mini player's width while the user drags its left/right edge.
 * The height is locked by the backend (min == max height), so only width
 * changes are persisted.
 */
async function syncCompactWidth() {
  if (!state.config.compact || applyingCompact) return;
  const win = api.currentWindow();
  if (!win) return;
  try {
    const [size, scale] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    const factor = Math.max(Number(scale) || 1, 0.1);
    const width = Math.round(
      clamp(Number(size.width) / factor, COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH),
    );
    if (width !== state.config.compactWidth) {
      state.config.compactWidth = width;
      saveConfigSoon();
    }
  } catch (err) {
    console.warn("compact width sync failed", err);
  }
}

async function handlePlayerAction(action) {
  switch (action) {
    case "toggle":
      await togglePlay();
      break;
    case "play":
      if (audio.paused) await play();
      break;
    case "pause":
      if (!audio.paused) audio.pause();
      break;
    case "stop":
      audio.pause();
      seekTo(0);
      syncMediaPlayback();
      break;
    case "next":
      await nextTrack();
      break;
    case "prev":
      await prevTrack();
      break;
    case "quit":
      await quitApplication();
      break;
    default:
      break;
  }
}

/* ==========================================================================
   Settings panel: autostart, folder watching, sleep timer
   ========================================================================== */

function setSettingsOpen(open) {
  if (open && state.config.compact) return;
  settingsOpen = Boolean(open);
  if (settingsOpen) setEqOpen(false);
  ui.setSettingsOpen(settingsOpen);
  if (settingsOpen) void syncAutostartFromOS();
}

async function syncAutostartFromOS() {
  if (!isTauri) return;
  try {
    const enabled = await api.getAutostart();
    ui.updateAutostartUI(Boolean(enabled));
  } catch (err) {
    console.warn("get_autostart failed", err);
  }
}

async function changeAutostart(enabled) {
  if (!isTauri) return;
  try {
    const actual = Boolean(await api.setAutostart(enabled));
    ui.updateAutostartUI(actual);
    ui.showToast(actual ? "Автозапуск в трей включён" : "Автозапуск в трей выключен", "success");
  } catch (err) {
    ui.showToast(errorText(err), "error");
    void syncAutostartFromOS();
  }
}

function stopSleepIntervals(timer) {
  if (timer?.tickId) window.clearInterval(timer.tickId);
  if (timer?.fadeId) window.clearInterval(timer.fadeId);
}

function clearSleepTimer() {
  if (sleepTimer) stopSleepIntervals(sleepTimer);
  sleepTimer = null;
  if (state.sleepFade !== 1) {
    state.sleepFade = 1;
    engine.setVolume(state.config.volume);
  }
  ui.updateSleepUI({ mode: "off", label: "Таймер выключен", active: false });
}

function startSleepFade(timer) {
  if (sleepTimer !== timer || timer.fading) return;
  timer.fading = true;
  const startedAt = performance.now();
  timer.fadeId = window.setInterval(() => {
    if (sleepTimer !== timer) {
      window.clearInterval(timer.fadeId);
      return;
    }
    const progress = clamp((performance.now() - startedAt) / SLEEP_FADE_MS, 0, 1);
    state.sleepFade = 1 - progress;
    engine.setVolume(state.config.volume * state.sleepFade);
    if (progress >= 1) {
      window.clearInterval(timer.fadeId);
      timer.fadeId = 0;
      audio.pause();
      clearSleepTimer();
      ui.showToast("Таймер сна: воспроизведение остановлено", "info");
    }
  }, 50);
}

function armSleepTimer(mode) {
  if (sleepTimer) stopSleepIntervals(sleepTimer);
  sleepTimer = null;
  state.sleepFade = 1;
  engine.setVolume(state.config.volume);

  if (!SLEEP_MODES.includes(mode) || mode === "off") {
    ui.updateSleepUI({ mode: "off", label: "Таймер выключен", active: false });
    return;
  }

  if (mode === "end") {
    sleepTimer = { mode, endsAt: 0, tickId: 0, fadeId: 0, fading: false };
    ui.updateSleepUI({ mode, label: "Остановка после текущего трека", active: true });
    return;
  }

  const minutes = Number(mode);
  const timer = {
    mode,
    endsAt: Date.now() + minutes * 60000,
    tickId: 0,
    fadeId: 0,
    fading: false,
  };
  sleepTimer = timer;

  const tick = () => {
    if (sleepTimer !== timer) return;
    const remaining = timer.endsAt - Date.now();
    if (remaining <= 0) {
      if (timer.tickId) window.clearInterval(timer.tickId);
      timer.tickId = 0;
      ui.updateSleepUI({ mode, label: "Затухание звука…", active: true });
      startSleepFade(timer);
      return;
    }
    const totalSeconds = Math.ceil(remaining / 1000);
    const mm = Math.floor(totalSeconds / 60);
    const ss = String(totalSeconds % 60).padStart(2, "0");
    ui.updateSleepUI({ mode, label: `Остановка через ${mm}:${ss}`, active: true });
  };
  timer.tickId = window.setInterval(tick, 1000);
  tick();
}

/* ==========================================================================
   Equalizer popover + sliders
   ========================================================================== */

function setEqOpen(open) {
  if (!eqUI) return;
  if (open) eqUI.open();
  else eqUI.close();
  ui.setEqButtonActive(open);
}

function initEqualizer() {
  eqUI = new EqualizerUI({
    panel: ui.els.eqPanel,
    presetsEl: ui.els.eqPresets,
    bandsEl: ui.els.eqBands,
    presetLabelEl: ui.els.eqPresetLabel,
    resetBtn: ui.els.btnEqReset,
    onBandInput: (index, db) => {
      const bands = [...state.config.eqBands];
      bands[index] = db;
      state.config.eqBands = bands;
      state.config.eqPreset = "custom";
      engine.setBand(index, db);
      eqUI.setPresetState("custom");
      saveConfigSoon();
    },
    onBandCommit: () => {
      saveConfigSoon();
    },
    onPreset: (name) => {
      const bands = EQ_PRESETS[name];
      applyEq(bands || EQ_PRESETS.Flat, bands ? name : "Flat");
    },
  });
}

function initSliders() {
  attachSlider(ui.els.progressSlider, {
    step: () => Math.min(0.25, 5 / Math.max(effectiveDuration(), 1)),
    onStart: () => {
      if (currentTrack()) state.seeking = true;
    },
    onInput: (fraction) => {
      if (!currentTrack()) {
        ui.updateProgress(0, 0);
        return;
      }
      state.seeking = true;
      const dur = effectiveDuration();
      state.seekPreview = fraction * dur;
      ui.els.timeCurrent.textContent = formatTime(state.seekPreview);
      setSlider(ui.els.progressSlider, fraction, `${formatTime(state.seekPreview)} из ${formatTime(dur)}`);
    },
    onCommit: (fraction) => {
      if (!currentTrack()) {
        state.seeking = false;
        ui.updateProgress(0, 0);
        return;
      }
      const dur = effectiveDuration();
      state.seeking = false;
      seekTo(fraction * dur);
    },
  });

  attachSlider(ui.els.volumeSlider, {
    step: 0.05,
    onInput: (fraction) => setVolume(fraction, { persist: false }),
    onCommit: (fraction) => setVolume(fraction, { persist: true }),
  });
  attachSlider(ui.els.compactVolumeSlider, {
    step: 0.05,
    onInput: (fraction) => setVolume(fraction, { persist: false }),
    onCommit: (fraction) => setVolume(fraction, { persist: true }),
  });
}

/* ==========================================================================
   Event wiring
   ========================================================================== */

function onGlobalKeydown(event) {
  const target = event.target;
  const isEditable =
    target instanceof Element &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable);

  // F11 toggles fullscreen from anywhere (even while typing).
  if (event.code === "F11") {
    event.preventDefault();
    if (!event.repeat) void toggleFullscreen();
    return;
  }

  // Escape closes the settings popover even when a switch has focus.
  if (event.code === "Escape" && !event.ctrlKey && !event.altKey && !event.metaKey) {
    if (settingsOpen) {
      event.preventDefault();
      setSettingsOpen(false);
      return;
    }
  }

  // Ctrl+F focuses the search field from anywhere (even while typing).
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.code === "KeyF") {
    event.preventDefault();
    ui.els.searchInput.focus();
    ui.els.searchInput.select();
    return;
  }

  if (isEditable) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  switch (event.code) {
    case "Space":
      event.preventDefault();
      if (!event.repeat) void togglePlay();
      break;
    case "ArrowLeft":
      event.preventDefault();
      seekBy(-5);
      break;
    case "ArrowRight":
      event.preventDefault();
      seekBy(5);
      break;
    case "ArrowUp":
      event.preventDefault();
      changeVolume(0.05);
      break;
    case "ArrowDown":
      event.preventDefault();
      changeVolume(-0.05);
      break;
    case "KeyM":
      if (!event.repeat) toggleMute();
      break;
    case "Escape":
      if (settingsOpen) setSettingsOpen(false);
      else if (eqUI?.isOpen) setEqOpen(false);
      else if (state.isFullscreen) void setFullscreen(false);
      break;
    default:
      break;
  }
}

/* --------------------------------------------------------------------------
   Track list drag-and-drop reordering
   -------------------------------------------------------------------------- */

let dragId = null;
const dragPointer = { x: 0, y: 0 };
let dragScrollRaf = 0;

// Auto-scroll while dragging a track near the top/bottom edge of the list.
const DRAG_SCROLL_EDGE = 56;
const DRAG_SCROLL_MAX_STEP = 18;

function clearDropIndicators() {
  ui.els.trackList.querySelectorAll(".is-drop-before, .is-drop-after").forEach((row) => {
    row.classList.remove("is-drop-before", "is-drop-after");
  });
}

function stopDragAutoScroll() {
  if (dragScrollRaf) {
    window.cancelAnimationFrame(dragScrollRaf);
    dragScrollRaf = 0;
  }
}

function endTrackDrag() {
  stopDragAutoScroll();
  ui.els.trackList.querySelector(".is-dragging")?.classList.remove("is-dragging");
  dragId = null;
  clearDropIndicators();
}

function onTrackDragStart(event) {
  if (!canReorderTracks()) {
    event.preventDefault();
    return;
  }
  const row = event.target.closest?.(".track");
  if (!row || !ui.els.trackList.contains(row)) return;
  dragId = row.dataset.id;
  dragPointer.x = event.clientX;
  dragPointer.y = event.clientY;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    try {
      event.dataTransfer.setData("text/plain", dragId);
    } catch {
      /* ignore */
    }
  }
  // Fade the source row on the next tick so the browser's drag image keeps
  // full opacity while the list itself highlights the dragged row.
  window.setTimeout(() => {
    if (dragId && dragId === row.dataset.id) row.classList.add("is-dragging");
  }, 0);
  startDragAutoScroll();
}

function rowAtPoint(x, y) {
  const element = document.elementFromPoint(x, y);
  const row = element?.closest?.(".track");
  return row && ui.els.trackList.contains(row) ? row : null;
}

function dropPlacement(row, clientY) {
  const rect = row.getBoundingClientRect();
  return clientY >= rect.top + rect.height / 2;
}

function highlightDropTarget(row, clientY) {
  clearDropIndicators();
  if (!row || row.dataset.id === dragId) return;
  row.classList.add(dropPlacement(row, clientY) ? "is-drop-after" : "is-drop-before");
}

function startDragAutoScroll() {
  if (!dragScrollRaf) dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
}

function stepDragAutoScroll() {
  dragScrollRaf = 0;
  if (!dragId) return;
  const list = ui.els.list;
  const rect = list.getBoundingClientRect();
  const { x, y } = dragPointer;
  const edge = Math.min(DRAG_SCROLL_EDGE, rect.height / 3);
  let speed = 0;
  if (y < rect.top + edge) {
    speed = -DRAG_SCROLL_MAX_STEP * clamp((rect.top + edge - y) / edge, 0, 1);
  } else if (y > rect.bottom - edge) {
    speed = DRAG_SCROLL_MAX_STEP * clamp((y - (rect.bottom - edge)) / edge, 0, 1);
  }
  if (speed !== 0) {
    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    const before = list.scrollTop;
    const delta = Math.sign(speed) * Math.max(1, Math.round(Math.abs(speed)));
    list.scrollTop = clamp(before + delta, 0, maxScroll);
    if (list.scrollTop !== before) {
      // Content scrolled under a stationary pointer: refresh the drop marker.
      highlightDropTarget(rowAtPoint(x, y), y);
    }
  }
  dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
}

function onTrackDragOver(event) {
  if (!dragId || !canReorderTracks()) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  dragPointer.x = event.clientX;
  dragPointer.y = event.clientY;
  highlightDropTarget(rowAtPoint(event.clientX, event.clientY), event.clientY);
}

function onTrackDrop(event) {
  if (!dragId || !canReorderTracks()) return;
  event.preventDefault();
  const row = rowAtPoint(event.clientX, event.clientY) || event.target.closest?.(".track");
  if (!row || !ui.els.trackList.contains(row)) {
    endTrackDrag();
    return;
  }
  const after = dropPlacement(row, event.clientY);
  const sourceId = dragId;
  const targetId = row.dataset.id;
  endTrackDrag();
  if (sourceId && targetId && sourceId !== targetId) moveTrack(sourceId, targetId, after);
}

function onTrackDragLeave(event) {
  if (!dragId) return;
  const related = event.relatedTarget;
  if (related instanceof Node && ui.els.list.contains(related)) return;
  clearDropIndicators();
}

function bindEvents() {
  // Titlebar
  ui.els.btnCompact.addEventListener("click", () => void applyCompact(!state.config.compact));
  ui.els.btnPin.addEventListener("click", () => void togglePin());
  ui.els.btnSettings.addEventListener("click", (event) => {
    event.stopPropagation();
    setSettingsOpen(!settingsOpen);
  });
  ui.els.btnSettingsClose.addEventListener("click", () => setSettingsOpen(false));
  ui.els.switchAutostart.addEventListener("change", () => {
    void changeAutostart(ui.els.switchAutostart.checked);
  });
  ui.els.switchAutoRefresh.addEventListener("change", () => {
    state.config.autoRefresh = ui.els.switchAutoRefresh.checked;
    ui.updateAutoRefreshUI(state.config.autoRefresh);
    saveConfigSoon();
  });
  ui.els.sleepOptions.addEventListener("click", (event) => {
    const button = event.target.closest("[data-sleep]");
    if (button) armSleepTimer(button.dataset.sleep);
  });
  ui.els.btnMinimize.addEventListener("click", () => void hideWindowToTray());
  ui.els.btnMaximize.addEventListener("click", () => void toggleMaximize());
  ui.els.btnClose.addEventListener("click", () => void quitApplication());
  // Standard Windows behaviour: double-clicking the titlebar (brand or empty
  // drag area) toggles Maximize / Restore. Buttons and pills are excluded.
  ui.els.titlebar.addEventListener("dblclick", (event) => {
    if (event.target.closest(".titlebar__btn, .titlebar__pill")) return;
    if (event.target.closest("[data-tauri-drag-region]")) void toggleMaximize();
  });

  // Invisible resize handles for the frameless window
  document.querySelectorAll(".resize-handle").forEach((handle) => {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const win = api.currentWindow();
      if (!win) return;
      try {
        const pending = win.startResizeDragging(handle.dataset.resize);
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch (err) {
        console.warn("startResizeDragging failed", err);
      }
    });
  });

  // Top bar
  ui.els.btnFolder.addEventListener("click", () => void selectFolder());
  ui.els.btnRefresh.addEventListener("click", () => void refreshLibrary());
  ui.els.accents.addEventListener("click", (event) => {
    const button = event.target.closest("[data-accent]");
    if (button) setAccent(button.dataset.accent);
  });

  // Search
  ui.els.btnClearSearch.addEventListener("click", () => clearSearch({ focus: true }));
  ui.els.searchInput.addEventListener("input", () => {
    state.query = ui.els.searchInput.value;
    ui.setSearchClearVisible(state.query.length > 0);
    scheduleSearchRender();
  });
  ui.els.searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      scheduleSearchRender.cancel();
      renderLibrary({ preserveScroll: false });
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (state.query) clearSearch({ focus: true });
      else ui.els.searchInput.blur();
    }
  });

  // Filter tabs
  ui.els.filterTabs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (button) setFilter(button.dataset.filter);
  });

  // Empty-state action buttons
  ui.els.emptyState.addEventListener("click", (event) => {
    const button = event.target.closest("[data-empty-action]");
    if (!button) return;
    const action = button.dataset.emptyAction;
    if (action === "select") void selectFolder();
    else if (action === "clear-search") clearSearch({ focus: true });
    else if (action === "show-all") setFilter("all");
  });

  // Track list (delegated)
  ui.els.trackList.addEventListener("click", (event) => {
    const row = event.target.closest(".track");
    if (!row) return;
    if (event.target.closest('[data-action="favorite"]')) {
      toggleFavorite(row.dataset.id);
      return;
    }
    void handleRowActivate(Number(row.dataset.index));
  });
  ui.els.trackList.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    if (event.target.closest("button")) return; // native button activation
    const row = event.target.closest(".track");
    if (row) {
      event.preventDefault();
      void handleRowActivate(Number(row.dataset.index));
    }
  });
  ui.els.trackList.addEventListener("dragstart", onTrackDragStart);
  ui.els.list.addEventListener("dragover", onTrackDragOver);
  ui.els.list.addEventListener("drop", onTrackDrop);
  ui.els.list.addEventListener("dragleave", onTrackDragLeave);
  ui.els.trackList.addEventListener("dragend", endTrackDrag);
  // Keep the pointer position fresh even when the cursor leaves the list while
  // dragging, so edge auto-scrolling keeps running at full speed.
  document.addEventListener("dragover", (event) => {
    if (!dragId) return;
    dragPointer.x = event.clientX;
    dragPointer.y = event.clientY;
  });
  ui.els.btnResetOrder.addEventListener("click", resetTrackOrder);

  // Transport
  ui.els.btnPlay.addEventListener("click", () => void togglePlay());
  ui.els.btnNext.addEventListener("click", () => void nextTrack());
  ui.els.btnPrev.addEventListener("click", () => void prevTrack());
  ui.els.btnShuffle.addEventListener("click", toggleShuffle);
  ui.els.btnRepeat.addEventListener("click", cycleRepeat);
  ui.els.btnMute.addEventListener("click", toggleMute);
  ui.els.btnCompactMute.addEventListener("click", toggleMute);
  // Mouse wheel over the mini-player volume block: ±5% per notch.
  ui.els.compactVolume.addEventListener(
    "wheel",
    (event) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      changeVolume(event.deltaY < 0 ? 0.05 : -0.05);
    },
    { passive: false },
  );

  // Equalizer popover
  ui.els.btnEq.addEventListener("click", (event) => {
    event.stopPropagation();
    setEqOpen(!eqUI?.isOpen);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!eqUI?.isOpen) return;
    if (ui.els.eqPanel.contains(event.target) || ui.els.btnEq.contains(event.target)) return;
    setEqOpen(false);
  });

  // Settings popover closes on outside clicks (the EQ panel is above it, so
  // opening the EQ panel does not close the settings panel through this path).
  document.addEventListener("pointerdown", (event) => {
    if (!settingsOpen) return;
    if (ui.els.settingsPanel.contains(event.target) || ui.els.btnSettings.contains(event.target)) {
      return;
    }
    setSettingsOpen(false);
  });

  // Audio element
  audio.addEventListener("loadedmetadata", onLoadedMetadata);
  audio.addEventListener("durationchange", onDurationChange);
  audio.addEventListener("timeupdate", onTimeUpdate);
  audio.addEventListener("play", onPlay);
  audio.addEventListener("pause", onPause);
  audio.addEventListener("ended", () => {
    if (sleepTimer?.mode === "end") {
      clearSleepTimer();
      finishPlaylist();
      ui.showToast("Таймер сна: воспроизведение остановлено", "info");
      return;
    }
    if (sleepTimer?.fading) {
      clearSleepTimer();
      finishPlaylist();
      return;
    }
    void nextTrack({ auto: true });
  });
  audio.addEventListener("error", onAudioError);

  // Global in-window shortcuts
  window.addEventListener("keydown", onGlobalKeydown);

  // Persist state when the page is hidden or about to unload
  window.addEventListener("pagehide", () => void persistNow());
  window.addEventListener("beforeunload", () => void persistNow());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) void persistNow();
    visualizer.sync();
  });
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

async function init() {
  hydrateIcons();
  initEqualizer();
  initSliders();
  bindEvents();

  ui.setFilterUI(state.filter);
  ui.setSearchClearVisible(false);
  ui.updateFullscreenUI(false);
  ui.updateMaximizeUI(false);
  ui.updateNowPlaying(null);
  ui.updateProgress(0, 0);
  ui.setSettingsOpen(false);
  ui.updateSleepUI({ mode: "off", label: "Таймер выключен", active: false });

  // Tray menu actions, global media keys and SMTC events arrive as events.
  try {
    await api.listen("player-action", (action) => {
      void handlePlayerAction(action);
    });
  } catch (err) {
    console.warn("player-action listener failed", err);
  }

  const extraListeners = [
    ["media-seek", (seconds) => seekTo(Number(seconds) || 0)],
    ["media-seek-by", (delta) => seekBy(Number(delta) || 0)],
    [
      "autostart-changed",
      (enabled) => {
        ui.updateAutostartUI(Boolean(enabled));
      },
    ],
    ["library-changed", () => scheduleAutoRefresh()],
    [
      "open-target",
      (path) => {
        if (typeof path === "string" && path) void openTargetFromPath(path);
      },
    ],
  ];
  for (const [event, handler] of extraListeners) {
    try {
      await api.listen(event, handler);
    } catch (err) {
      console.warn(`${event} listener failed`, err);
    }
  }

  if (!isTauri) {
    renderLibrary();
    updateLibraryChrome();
    ui.showToast("Tauri IPC недоступен: запустите приложение через `cargo tauri dev`", "error");
    return;
  }

  // Keep the Maximize / Restore button in sync with the real window state
  // (Win+Up, snap layouts, titlebar double-click, etc.).
  const mainWindow = api.currentWindow();
  if (mainWindow) {
    try {
      await mainWindow.onResized(() => {
        void syncMaximizeUI();
        void syncCompactWidth();
      });
    } catch (err) {
      console.warn("onResized listener failed", err);
    }
    await syncMaximizeUI();
  }

  // 1. Load persisted config
  try {
    const saved = await api.getSavedConfig();
    if (saved && typeof saved === "object") {
      state.config = {
        ...DEFAULT_CONFIG,
        ...saved,
        eqBands: normalizeBands(saved.eqBands),
        favorites: Array.isArray(saved.favorites) ? saved.favorites : [],
      };
    }
  } catch (err) {
    console.error("get_saved_config failed", err);
    ui.showToast("Не удалось прочитать сохранённые настройки", "error");
  }

  // Normalise fields that might be missing in an older config file.
  state.config.volume = clamp(Number(state.config.volume) || 0, 0, 1);
  state.config.accent = ACCENTS.includes(state.config.accent) ? state.config.accent : "emerald";
  state.config.repeat = REPEAT_ORDER.includes(state.config.repeat) ? state.config.repeat : "off";
  state.config.shuffle = Boolean(state.config.shuffle);
  state.config.muted = Boolean(state.config.muted);
  state.config.alwaysOnTop = Boolean(state.config.alwaysOnTop);
  state.config.compact = Boolean(state.config.compact);
  const savedCompactWidth = Number(state.config.compactWidth);
  state.config.compactWidth = Number.isFinite(savedCompactWidth)
    ? clamp(Math.round(savedCompactWidth), COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH)
    : 400;
  state.config.autoRefresh = state.config.autoRefresh !== false;
  state.config.trackOrder = Array.isArray(state.config.trackOrder)
    ? state.config.trackOrder.filter((id) => typeof id === "string" && id.length > 0)
    : [];
  if (!EQ_PRESETS[state.config.eqPreset] && state.config.eqPreset !== "custom") {
    state.config.eqPreset = "Flat";
  }
  state.favorites = new Set(state.config.favorites);

  // 2. Reflect saved settings in the UI and the audio engine
  ui.updateAccentUI(state.config.accent);
  visualizer.setAccent(state.config.accent);
  engine.setVolume(state.config.volume);
  engine.setMuted(state.config.muted);
  ui.updateVolumeUI(state.config.volume, state.config.muted);
  applyEq(state.config.eqBands, state.config.eqPreset, { persist: false });
  ui.updateShuffleUI(state.config.shuffle);
  ui.updateRepeatUI(state.config.repeat);
  ui.updatePinUI(state.config.alwaysOnTop);
  ui.updateAutoRefreshUI(state.config.autoRefresh);
  ui.updateAutostartUI(false);
  void syncAutostartFromOS();
  setEqOpen(false);
  setSettingsOpen(false);

  // 3. Restore compact window mode (also resizes the real window)
  if (state.config.compact) {
    applyingCompact = true;
    try {
      const updated = await api.setCompactMode(true);
      state.config.compact = Boolean(updated?.compact ?? true);
      const width = Number(updated?.compactWidth);
      if (Number.isFinite(width)) {
        state.config.compactWidth = clamp(Math.round(width), COMPACT_MIN_WIDTH, COMPACT_MAX_WIDTH);
      }
      ui.updateCompactUI(state.config.compact);
    } catch (err) {
      console.error("restore compact mode failed", err);
      state.config.compact = false;
      ui.updateCompactUI(false);
    } finally {
      window.setTimeout(() => {
        applyingCompact = false;
      }, 300);
    }
  } else {
    ui.updateCompactUI(false);
  }

  // 4. Restore the music library and last played track
  const folder = state.config.musicFolder;
  if (folder) {
    setLoading(true);
    try {
      const result = await api.scanFolder(folder);
      applyScanResult(result, { restoreSession: true });
      if (result.skipped > 0) {
        ui.showToast(
          `Не удалось прочитать ${result.skipped} ${pluralRu(result.skipped, "файл", "файла", "файлов")}`,
          "info",
        );
      }
    } catch (err) {
      console.error("startup scan failed", err);
      state.folder = null;
      state.tracks = [];
      state.trackIndex = new Map();
      state.skipped = 0;
      state.favorites = new Set();
      state.config.musicFolder = null;
      state.config.lastTrack = null;
      state.config.position = 0;
      state.config.favorites = [];
      state.config.trackOrder = [];
      renderLibrary();
      updateLibraryChrome();
      saveConfigSoon();
      ui.showToast(`Не удалось загрузить папку: ${errorText(err)}`, "error");
    } finally {
      setLoading(false);
    }
  } else {
    renderLibrary();
    updateLibraryChrome();
  }

  // 5. A folder or audio file passed on the command line ("Открыть с помощью")
  let launchTarget = null;
  try {
    launchTarget = await api.takeLaunchTarget();
  } catch (err) {
    console.warn("take_launch_target failed", err);
  }
  if (launchTarget) await openTargetFromPath(launchTarget);
}

void init();
