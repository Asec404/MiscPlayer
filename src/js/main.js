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
import { computeStats, renderHistory, renderOverview } from "./stats.js";
import * as ui from "./ui.js";
import { basename, clamp, debounce, formatTime, normalizeText, pluralRu, tracksLabel } from "./utils.js";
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
  windowX: null,
  windowY: null,
  windowWidth: 1180,
  windowHeight: 760,
  sortField: null,
  sortDir: "asc",
  normalizeVolume: false,
  crossfadeSec: 0,
};

const REPEAT_ORDER = ["off", "all", "one"];
const ACCENTS = ["emerald", "violet", "amber", "ice"];
const SORT_FIELDS = ["title", "artist", "album", "duration"];
const COMPACT_MIN_WIDTH = 360;
const COMPACT_MAX_WIDTH = 720;
const WINDOW_MIN_WIDTH = 820;
const WINDOW_MIN_HEIGHT = 540;
const WINDOW_MAX_SIZE = 10000;
const SLEEP_FADE_MS = 4000;
const SLEEP_MODES = ["off", "15", "30", "60", "end"];
const HISTORY_MIN_SECONDS = 2;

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
  selection: new Set(),
  queue: [],
  history: [],
  statsTab: "overview",
  statsPeriod: "30",
};

const engine = new AudioEngine(ui.els.audio, ui.els.audioB);
// The currently active deck element. Reassigned whenever a crossfade swaps decks.
let audio = engine.activeAudio;
const visualizer = new Visualizer(ui.els.visualizer, engine);

let eqUI = null;
let duration = 0; // duration of the loaded track, seconds
let pendingSeek = null; // position (seconds) to apply on `loadedmetadata`
let shuffleBag = [];
let lastPeriodicSave = 0;
let lastMediaDuration = 0;
let applyingCompact = false;
let settingsOpen = false;
let queueOpen = false;
let statsOpen = false;
let lyricsOpen = false;
let lyrics = {
  trackId: null,
  status: "idle", // idle | loading | synced | plain | none | error
  source: "",
  lines: [],
  activeIndex: -1,
  dots: "none", // "none" | "intro" | index of the line followed by a long pause
  requestId: 0,
};
let tagEditingId = null;
let tagCoverPath = null;
let tagBusy = false;
let tagFocusId = null;
let sleepTimer = null;
let autoRefreshRetry = 0;
let autoRefreshSilentOnce = false;
let skipAutoRefreshUntil = 0;
let contextTrackIds = [];
let confirmAction = null;
let confirmBusy = false;
let confirmFocusId = null;
let selectionAnchorId = null;
let suppressRowClickUntil = 0;
let historySession = null;
let boundsSaveTimer = 0;
let configLoaded = false;
let lastTrayTrackId = null;
let lastTrayCover = null;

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
      const haystack = normalizeText(
        `${track.title || ""} ${track.artist || ""} ${track.album || ""} ${track.fileName || ""}`,
      );
      if (!tokens.every((token) => haystack.includes(token))) continue;
    }
    result.push({ track, index });
  }
  return result;
}

/** Pointer drag-and-drop reordering is only allowed on the full library list. */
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

/** Column comparator for the active sort field (ties fall back to artist/title). */
function compareByField(field, a, b) {
  const tieBreak = () =>
    compareText(a.artist, b.artist) ||
    compareText(a.title, b.title) ||
    compareText(a.fileName, b.fileName);
  switch (field) {
    case "title":
      return compareText(a.title, b.title) || tieBreak();
    case "artist":
      return compareText(a.artist, b.artist) || tieBreak();
    case "album":
      return compareText(a.album, b.album) || tieBreak();
    case "duration": {
      const left = Number.isFinite(a.duration) ? a.duration : 0;
      const right = Number.isFinite(b.duration) ? b.duration : 0;
      return left - right || tieBreak();
    }
    default:
      return tieBreak();
  }
}

/** Sort the library by a column (clicking the active column flips direction). */
function applySort(field) {
  if (!SORT_FIELDS.includes(field) || state.tracks.length === 0) return;
  if (state.config.sortField === field) {
    state.config.sortDir = state.config.sortDir === "desc" ? "asc" : "desc";
  } else {
    state.config.sortField = field;
    state.config.sortDir = field === "duration" ? "desc" : "asc";
  }
  const direction = state.config.sortDir === "desc" ? -1 : 1;
  const previousId = currentId();
  state.tracks = [...state.tracks].sort(
    (a, b) => direction * compareByField(field, a, b) || compareTracksAlphabetically(a, b),
  );
  commitTrackOrder(previousId);
  saveConfigSoon();
}

/** Show/hide the "К текущему треку" and "M3U" buttons in the list toolbar. */
function syncLibraryActionButtons() {
  ui.setLibraryActionsVisible({
    current: Boolean(currentId()) && state.tracks.length > 0,
    exportable: state.tracks.length > 0,
  });
}

function renderLibrary({ preserveScroll = false } = {}) {
  if (!ui.els.trackMenu.hidden) closeTrackMenu();
  const scrollTop = ui.els.list.scrollTop;
  const visible = getVisibleTracks();

  // Selection only ever contains tracks that still exist in the library.
  state.selection = new Set(
    [...state.selection].filter((id) => state.trackIndex.has(id)),
  );
  const selectedIds = state.selection;
  const allFavorite =
    selectedIds.size > 0 && [...selectedIds].every((id) => state.favorites.has(id));

  ui.renderTrackList({
    visible,
    currentId: currentId(),
    isPlaying: state.isPlaying,
    favorites: state.favorites,
    selectedIds,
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

  ui.setResetOrderVisible(
    state.tracks.length > 1 && (state.config.sortField != null || !isAlphabeticalOrder()),
  );
  syncLibraryActionButtons();
  ui.updateSortUI(state.config.sortField, state.config.sortDir);
  ui.updateSelectionUI({ count: selectedIds.size, allFavorite });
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
  // Manual dragging produces a custom order, so the column sort indicator is cleared.
  state.config.sortField = null;
  state.config.sortDir = "asc";
  commitTrackOrder(previousId);
}

/** Restore the default alphabetical order (artist, then title). */
function resetTrackOrder() {
  if (state.tracks.length < 2) return;
  const previousId = currentId();
  state.config.sortField = null;
  state.config.sortDir = "asc";
  state.tracks = [...state.tracks].sort(compareTracksAlphabetically);
  commitTrackOrder(previousId);
  ui.showToast("Порядок треков сброшен по алфавиту", "info");
}

/** Scroll the playing track into view (clearing filters/search when needed). */
function revealCurrentTrack() {
  const id = currentId();
  if (!id) return;
  let changed = false;
  if (state.filter !== "all") {
    state.filter = "all";
    ui.setFilterUI("all");
    changed = true;
  }
  if (state.query) {
    state.query = "";
    ui.els.searchInput.value = "";
    ui.setSearchClearVisible(false);
    changed = true;
  }
  if (changed) renderLibrary({ preserveScroll: false });
  const row = [...ui.els.trackList.children].find((el) => el.dataset.id === id);
  if (!row) return;
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.classList.remove("is-flash");
  void row.offsetWidth;
  row.classList.add("is-flash");
  row.focus({ preventScroll: true });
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
  if (state.selection.size > 0) clearSelection({ render: false });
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
  if (state.selection.size > 0) clearSelection({ render: false });
  ui.setFilterUI(next);
  renderLibrary({ preserveScroll: false });
  ui.els.list.scrollTop = 0;
}

/* ==========================================================================
   Audio graph settings: volume, equalizer, shuffle, repeat, accent
   ========================================================================== */

/**
 * Linear ReplayGain multiplier for a track (1 = untouched).
 * Track/album gain raises or lowers the level; the peak value prevents
 * clipping when the gain would push samples above full scale.
 */
function computeNormalization(track) {
  if (!state.config.normalizeVolume || !track) return 1;
  const hasGain = Number.isFinite(track.replayGain);
  const hasPeak = Number.isFinite(track.replayPeak) && track.replayPeak > 0;
  if (!hasGain && !hasPeak) return 1;
  let factor = hasGain ? 10 ** (track.replayGain / 20) : 1;
  if (hasPeak) factor = Math.min(factor, 1 / track.replayPeak);
  if (!Number.isFinite(factor) || factor <= 0) return 1;
  return clamp(factor, 0.05, 4);
}

function applyNormalization(track = currentTrack()) {
  engine.setNormalization(computeNormalization(track));
}

function setVolume(volume, { persist = true, unmute = true } = {}) {
  const next = clamp(Number.isFinite(volume) ? volume : 0, 0, 1);
  state.config.volume = next;
  if (unmute && next > 0) state.config.muted = false;
  engine.setVolume(next * state.sleepFade);
  engine.setMuted(state.config.muted);
  ui.updateVolumeUI(next, state.config.muted);
  syncTrayState();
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
  syncTrayState();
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
  syncTrayState();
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
    pauseActiveDeck();
  }
}

/** Pause the active deck, cancelling any crossfade in progress first. */
function pauseActiveDeck() {
  if (engine.crossfading) engine.cancelCrossfade();
  audio = engine.activeAudio;
  audio.pause();
}

async function loadTrack(index, { autoplay = false, startAt = 0 } = {}) {
  const track = state.tracks[index];
  if (!track) return;

  // A manual switch always wins over a running crossfade.
  if (engine.crossfading) engine.cancelCrossfade();
  audio = engine.activeAudio;

  const same = audio.dataset.trackId === track.id && state.currentIndex === index;
  state.currentIndex = index;

  if (!same) {
    finalizeHistorySession(false);
    duration = Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0;
    pendingSeek = startAt > 0 ? startAt : null;
    state.seeking = false;
    state.isPlaying = false;
    state.config.position = startAt > 0 ? startAt : 0;

    audio.dataset.trackId = track.id;
    audio.src = api.convertFileSrc(track.path);
    audio.load();

    applyNormalization(track);
    updateTrayTooltipFor(track);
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
  syncLibraryActionButtons();
  if (!same) ui.updateProgress(pendingSeek ?? 0, effectiveDuration());
  ui.revealCurrent(track.id);
  syncMediaMetadata(track);
  syncTrayState();
  if (!same) resetLyricsForTrack(track);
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
    syncTrayState();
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

/** Pop the next queued track id (if it still exists) and return its index. */
function consumeQueueIndex() {
  while (state.queue.length > 0) {
    const id = state.queue.shift();
    if (state.trackIndex.has(id)) {
      renderQueue();
      return state.trackIndex.get(id);
    }
  }
  renderQueue();
  return -1;
}

/** Pick the next track index, honouring the play queue, shuffle and repeat. */
function pickNextIndex({ auto = false } = {}) {
  const count = state.tracks.length;
  if (count === 0) return -1;
  if (state.currentIndex < 0) return state.config.shuffle ? Math.floor(Math.random() * count) : 0;

  // "Играть следующим" / "Добавить в очередь" always win over the normal order.
  const queued = consumeQueueIndex();
  if (queued >= 0) return queued;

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
  if (engine.crossfading) engine.cancelCrossfade();
  audio = engine.activeAudio;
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
  syncTrayState();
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

/* ==========================================================================
   Crossfade between tracks
   ========================================================================== */

/**
 * Start a crossfade into the next track when the active one is close to its
 * end. The next track is chosen with the same queue / shuffle / repeat rules
 * as a normal automatic advance.
 */
function maybeStartCrossfade() {
  if (engine.crossfading) return;
  if (!state.isPlaying || state.seeking) return;
  const track = currentTrack();
  if (!track) return;
  if (state.config.repeat === "one") return;
  if (sleepTimer?.mode === "end" || sleepTimer?.fading) return;
  const configured = clamp(Math.round(Number(state.config.crossfadeSec) || 0), 0, 12);
  if (configured <= 0) return;
  const dur = effectiveDuration();
  if (dur <= 0) return;
  const position = audio.currentTime || 0;
  if (position <= 0) return;
  // A track shorter than the configured crossfade uses half its length so the
  // fade never swallows the whole track and chains into another one instantly.
  const fade = Math.min(configured, dur / 2);
  if (dur - position > fade) return;
  const nextIndex = pickNextIndex({ auto: true });
  if (nextIndex < 0) return;
  void startCrossfadeTo(nextIndex, fade);
}

/** Load `nextIndex` on the idle deck, update the UI and ramp the two decks. */
async function startCrossfadeTo(nextIndex, fadeSeconds) {
  const nextTrackObj = state.tracks[nextIndex];
  if (!nextTrackObj) return;

  // Finish the outgoing track's listening session at the transition point.
  flushHistoryProgress();
  void finalizeHistorySession(true);

  const nextAudio = engine.activateInactive();
  audio = nextAudio;

  duration =
    Number.isFinite(nextTrackObj.duration) && nextTrackObj.duration > 0 ? nextTrackObj.duration : 0;
  pendingSeek = null;
  state.seeking = false;
  state.seekPreview = 0;
  state.currentIndex = nextIndex;
  state.config.lastTrack = nextTrackObj.id;
  state.config.position = 0;

  nextAudio.dataset.trackId = nextTrackObj.id;
  nextAudio.src = api.convertFileSrc(nextTrackObj.path);
  nextAudio.load();

  applyNormalization(nextTrackObj);
  updateTrayTooltipFor(nextTrackObj);
  ui.updatePlayButtons(true);
  ui.updateNowPlaying(nextTrackObj);
  ui.syncPlayingState(nextTrackObj.id, true);
  ui.updateProgress(0, duration);
  ui.revealCurrent(nextTrackObj.id);
  syncLibraryActionButtons();
  syncMediaMetadata(nextTrackObj);
  syncMediaPlayback();
  syncTrayState();
  saveConfigSoon();
  resetLyricsForTrack(nextTrackObj);

  try {
    await engine.resume();
    await nextAudio.play();
    engine.startCrossfade(fadeSeconds);
  } catch (err) {
    console.error("crossfade playback failed", err);
    audio.dataset.trackId = "";
    engine.cancelCrossfade();
    await loadTrack(nextIndex, { autoplay: true, startAt: 0 });
  }
}

/* ==========================================================================
   Play queue ("Играть следующим" / "Добавить в очередь")
   ========================================================================== */

function trackTitle(id) {
  const index = state.trackIndex.get(id);
  return index != null ? state.tracks[index]?.title || "Без названия" : "Без названия";
}

function validQueueIds(ids) {
  return (Array.isArray(ids) ? ids : [ids]).filter((id) => state.trackIndex.has(id));
}

function renderQueue() {
  const valid = state.queue.filter((id) => state.trackIndex.has(id));
  if (valid.length !== state.queue.length) state.queue = valid;
  ui.renderQueue(valid.map((id) => state.tracks[state.trackIndex.get(id)]).filter(Boolean));
}

function playNext(ids) {
  const list = validQueueIds(ids);
  if (list.length === 0) return;
  state.queue = state.queue.filter((id) => !list.includes(id));
  state.queue.unshift(...list);
  renderQueue();
  ui.showToast(
    list.length === 1
      ? `«${trackTitle(list[0])}» будет воспроизведён следующим`
      : `Следующими будут воспроизведены выбранные треки (${list.length})`,
    "info",
  );
}

function addToQueue(ids) {
  const list = validQueueIds(ids);
  if (list.length === 0) return;
  state.queue = state.queue.filter((id) => !list.includes(id));
  state.queue.push(...list);
  renderQueue();
  ui.showToast(
    list.length === 1
      ? `«${trackTitle(list[0])}» добавлен в очередь`
      : `Добавлено в очередь: ${list.length} ${pluralRu(list.length, "трек", "трека", "треков")}`,
    "info",
  );
}

function removeFromQueue(id) {
  state.queue = state.queue.filter((item) => item !== id);
  renderQueue();
}

function clearQueue() {
  if (state.queue.length === 0) return;
  state.queue = [];
  renderQueue();
  ui.showToast("Очередь очищена", "info");
}

async function playQueueItem(id) {
  const index = state.trackIndex.get(id);
  if (index == null) return;
  removeFromQueue(id);
  await loadTrack(index, { autoplay: true, startAt: 0 });
}

function setQueueOpen(open) {
  const next = Boolean(open) && !state.config.compact;
  queueOpen = next;
  if (next) {
    setSettingsOpen(false);
    setEqOpen(false);
    closeLyrics();
    closeTrackMenu();
  }
  ui.setQueueOpen(next);
}

/* ==========================================================================
   Lyrics panel (local .lrc → cache → LRCLIB)
   ========================================================================== */

const LRC_TIME_GLOBAL = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LRC_TIME_STRIP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LRC_WORD_TIME = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
/** Gap (seconds) between two lines that starts a new verse/block. */
const LYRICS_BREAK_GAP = 3.5;
/** Minimum instrumental intro (seconds before the first line) for pause dots. */
const LYRICS_INTRO_DOTS_MIN = 3.5;
/** Gap (seconds) between lines long enough for the pause dots. */
const LYRICS_PAUSE_DOTS_MIN = 4.5;
/** Seconds after a line starts before the pause dots appear in a long gap. */
const LYRICS_PAUSE_DOTS_DELAY = 2.5;

/**
 * Parse LRC text into sorted `{ time, text }` lines (supports multiple tags per
 * line). Besides `time` and `text` every line gets:
 *  - `gapAfter` — seconds until the next line (`null` for the last line);
 *  - `breakAfter` — the next line starts a new block (a blank / text-less
 *    line in the source or a gap longer than `LYRICS_BREAK_GAP`);
 *  - `pauseDots` — the gap is longer than `LYRICS_PAUSE_DOTS_MIN`, so the
 *    instrumental dots can appear in it.
 */
function parseLrc(text) {
  const lines = [];
  let blankBefore = false;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    if (rawLine.trim() === "") {
      blankBefore = true;
      continue;
    }
    const stamps = [];
    LRC_TIME_GLOBAL.lastIndex = 0;
    let match;
    while ((match = LRC_TIME_GLOBAL.exec(rawLine)) !== null) {
      const minutes = Number(match[1]) || 0;
      const seconds = Number(match[2]) || 0;
      const fraction = match[3] != null ? Number(match[3]) / 10 ** match[3].length : 0;
      stamps.push(minutes * 60 + seconds + fraction);
    }
    if (stamps.length === 0) continue;
    const content = rawLine
      .replace(LRC_TIME_STRIP, "")
      .replace(LRC_WORD_TIME, "")
      .trim();
    if (!content) {
      // A timestamped line without text marks an explicit instrumental break.
      blankBefore = true;
      continue;
    }
    stamps.forEach((time, stampIndex) => {
      lines.push({ time, text: content, blankBefore: blankBefore && stampIndex === 0 });
    });
    blankBefore = false;
  }
  lines.sort((a, b) => a.time - b.time);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1] || null;
    const gap = next ? next.time - line.time : null;
    line.gapAfter = gap;
    line.pauseDots = gap != null && gap > LYRICS_PAUSE_DOTS_MIN;
    line.breakAfter = Boolean(next) && (Boolean(next.blankBefore) || gap > LYRICS_BREAK_GAP);
    delete line.blankBefore;
  }
  return lines;
}

function lyricsSourceLabel(source, synced) {
  const kind = synced ? "Синхронизированный текст" : "Текст песни";
  if (source === "lrc") return `${kind} · файл .lrc`;
  if (source === "lrclib") return `${kind} · LRCLIB`;
  return kind;
}

function setLyricsOpen(open) {
  const next = Boolean(open) && !state.config.compact;
  if (!next) {
    closeLyrics();
    return;
  }
  lyricsOpen = true;
  setSettingsOpen(false);
  setEqOpen(false);
  setQueueOpen(false);
  closeTrackMenu();
  ui.setLyricsOpen(true);

  const track = currentTrack();
  if (!track) {
    lyrics.trackId = null;
    lyrics.status = "none";
    lyrics.lines = [];
    lyrics.activeIndex = -1;
    lyrics.dots = "none";
    ui.updateLyricsSubtitle("");
    ui.renderLyricsState({
      title: "Трек не выбран",
      text: "Включите трек из библиотеки, чтобы увидеть его текст.",
    });
    return;
  }
  if (lyrics.trackId !== track.id || lyrics.status === "idle") {
    void loadLyrics({ track });
  } else if (lyrics.status === "synced") {
    syncLyricsToTime();
  }
}

function closeLyrics() {
  if (!lyricsOpen) return;
  lyricsOpen = false;
  ui.setLyricsOpen(false);
}

async function loadLyrics({ track = currentTrack(), force = false } = {}) {
  if (!track) return;
  const requestId = ++lyrics.requestId;
  lyrics.trackId = track.id;
  lyrics.status = "loading";
  lyrics.source = "";
  lyrics.lines = [];
  lyrics.activeIndex = -1;
  lyrics.dots = "none";
  ui.updateLyricsSubtitle("");
  ui.resetLyricsActive();
  ui.renderLyricsLoading(
    "Ищем текст…",
    "Проверяем файл .lrc рядом с треком, кэш и базу LRCLIB",
  );

  let result = null;
  let error = null;
  try {
    result = await api.getLyrics(
      track.id,
      track.title || "",
      track.artist || "",
      track.album || "",
      effectiveDuration(),
      force,
    );
  } catch (err) {
    error = err;
  }

  if (requestId !== lyrics.requestId) return;
  if (lyrics.trackId !== currentId()) return;

  if (error) {
    lyrics.status = "error";
    lyrics.source = "";
    lyrics.lines = [];
    lyrics.activeIndex = -1;
    lyrics.dots = "none";
    ui.updateLyricsSubtitle("Ошибка поиска");
    ui.renderLyricsState({
      title: "Не удалось загрузить текст",
      text: `${errorText(error)}. Проверьте подключение к интернету и попробуйте ещё раз.`,
      retryLabel: "Повторить поиск",
    });
    return;
  }

  const syncedText = typeof result?.syncedLyrics === "string" ? result.syncedLyrics : "";
  const plainText = typeof result?.plainLyrics === "string" ? result.plainLyrics : "";
  const source = typeof result?.source === "string" ? result.source : "";
  const lines = syncedText ? parseLrc(syncedText) : [];

  if (lines.length > 0) {
    lyrics.status = "synced";
    lyrics.source = source;
    lyrics.lines = lines;
    lyrics.activeIndex = -1;
    lyrics.dots = "none";
    ui.updateLyricsSubtitle(lyricsSourceLabel(source, true));
    ui.renderLyricsSynced(lines, { introDots: lines[0].time > LYRICS_INTRO_DOTS_MIN });
    syncLyricsToTime();
    return;
  }

  if (plainText.trim().length > 0) {
    lyrics.status = "plain";
    lyrics.source = source;
    lyrics.lines = [];
    lyrics.activeIndex = -1;
    lyrics.dots = "none";
    ui.updateLyricsSubtitle(lyricsSourceLabel(source, false));
    ui.renderLyricsPlain(plainText.trim());
    return;
  }

  lyrics.status = "none";
  lyrics.source = source;
  lyrics.lines = [];
  lyrics.activeIndex = -1;
  lyrics.dots = "none";
  ui.updateLyricsSubtitle("Текст не найден");
  ui.renderLyricsState({
    title: "Текст не найден",
    text: "Для этого трека нет синхронизированного или обычного текста. Можно повторить поиск в LRCLIB или положить рядом с аудиофайлом одноимённый .lrc.",
    retryLabel: "Повторить поиск",
  });
}

/** Reset lyrics when the current track changes; reloads them if the panel is open. */
function resetLyricsForTrack(track) {
  lyrics.requestId++;
  lyrics.trackId = track ? track.id : null;
  lyrics.status = "idle";
  lyrics.source = "";
  lyrics.lines = [];
  lyrics.activeIndex = -1;
  lyrics.dots = "none";
  ui.resetLyricsActive();
  if (!lyricsOpen) return;
  if (track) {
    void loadLyrics({ track });
    return;
  }
  ui.updateLyricsSubtitle("");
  ui.renderLyricsState({
    title: "Трек не выбран",
    text: "Включите трек из библиотеки, чтобы увидеть его текст.",
  });
}

/**
 * Highlight the line that matches the active deck's current position and
 * decide whether the instrumental pause dots should be shown: in a long intro
 * before the first line, or in a long gap between two lines once the current
 * line has sounded out.
 */
function syncLyricsToTime() {
  if (!lyricsOpen || lyrics.status !== "synced" || lyrics.lines.length === 0) return;
  const position = (audio.currentTime || 0) + 0.2;
  const lines = lyrics.lines;
  let index = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= position) index = i;
    else break;
  }
  let dots = "none";
  if (index < 0) {
    if (lines[0].time > LYRICS_INTRO_DOTS_MIN && position < lines[0].time) dots = "intro";
  } else if (index < lines.length - 1) {
    const line = lines[index];
    if (line.pauseDots && position - line.time > LYRICS_PAUSE_DOTS_DELAY) dots = index;
  }
  const lineChanged = index !== lyrics.activeIndex;
  if (!lineChanged && dots === lyrics.dots) return;
  lyrics.activeIndex = index;
  lyrics.dots = dots;
  ui.setLyricsActiveLine(index, { dots, scroll: lineChanged });
}

function retryLyrics() {
  const track = currentTrack();
  if (!track) return;
  void loadLyrics({ track, force: true });
}

/* ==========================================================================
   Tray tooltip
   ========================================================================== */

function updateTrayTooltipFor(track) {
  if (!isTauri) return;
  const text = track
    ? `${track.title || "Без названия"}${track.artist ? ` — ${track.artist}` : ""}`
    : null;
  api.updateTrayTooltip(text).catch((err) => {
    console.warn("update_tray_tooltip failed", err);
  });
}

/* ==========================================================================
   Tray hover mini-player snapshot
   ========================================================================== */

/**
 * Push the current playback state to the backend so the tray hover popup can
 * show it. The cover (a large data URI) is only attached when the track or the
 * cover actually changes; routine updates carry just the lightweight fields.
 */
function syncTrayState() {
  if (!isTauri) return;
  const track = currentTrack();
  const trackId = track?.id || "";
  const cover = track ? track.cover || null : null;
  const coverChanged = trackId !== lastTrayTrackId || cover !== lastTrayCover;
  lastTrayTrackId = trackId;
  lastTrayCover = cover;
  const position = track
    ? state.seeking
      ? state.seekPreview
      : audio.currentTime || state.config.position || 0
    : 0;
  api
    .updateTrayState({
      trackId,
      hasTrack: Boolean(track),
      title: track?.title || "",
      artist: track?.artist || "",
      cover: coverChanged ? cover : null,
      coverChanged,
      duration: effectiveDuration(),
      position,
      isPlaying: state.isPlaying,
      volume: state.config.volume,
      muted: state.config.muted,
      accent: state.config.accent,
    })
    .catch((err) => {
      console.warn("update_tray_state failed", err);
    });
}

/* ==========================================================================
   Listening history recording
   ========================================================================== */

/** Add the time played since the last sample (seeks are ignored). */
function flushHistoryProgress() {
  if (!historySession) return;
  const now = audio.currentTime || 0;
  const delta = now - historySession.lastTime;
  if (delta > 0 && delta < 5) historySession.listened += delta;
  historySession.lastTime = now;
}

/** Start a session for the playing track when none is active yet. */
function ensureHistorySession() {
  if (!isTauri || !state.isPlaying) return;
  const track = currentTrack();
  if (!track) return;
  if (historySession && historySession.trackId === track.id) return;
  finalizeHistorySession(false);
  const session = {
    trackId: track.id,
    listened: 0,
    lastTime: audio.currentTime || 0,
    completed: false,
    ready: null,
  };
  historySession = session;
  session.ready = api
    .historyStart({
      trackId: track.id,
      title: track.title || "Без названия",
      artist: track.artist || "",
      album: track.album || "",
      duration: effectiveDuration(),
    })
    .then((entry) => (entry && Number.isFinite(Number(entry.id)) ? Number(entry.id) : null))
    .catch((err) => {
      console.warn("history_start failed", err);
      return null;
    });
}

/** Persist an in-progress session without ending it (used on pause). */
function checkpointHistorySession() {
  const session = historySession;
  if (!session) return;
  flushHistoryProgress();
  if (session.listened < HISTORY_MIN_SECONDS && !session.completed) return;
  const listened = session.listened;
  session.ready
    .then((id) => {
      if (id == null) return null;
      return api.historyFinish(id, listened, session.completed);
    })
    .catch((err) => console.warn("history_finish failed", err));
}

/** Finish the active session (very short ones are dropped by the backend). */
function finalizeHistorySession(completed = false) {
  const session = historySession;
  if (!session) return null;
  if (audio.dataset.trackId === session.trackId) flushHistoryProgress();
  historySession = null;
  if (completed) session.completed = true;
  const listened = session.listened;
  return session.ready
    .then((id) => {
      if (id == null) return null;
      return api.historyFinish(id, listened, session.completed);
    })
    .then(() => {
      if (statsOpen) void reloadHistory();
    })
    .catch((err) => {
      console.warn("history_finish failed", err);
    });
}

/* --------------------------------------------------------------------------
   <audio> element events
   -------------------------------------------------------------------------- */

/** Ignore events coming from the outgoing deck while a crossfade is running. */
function isActiveDeckEvent(event) {
  return !event || event.currentTarget === audio;
}

function onLoadedMetadata(event) {
  if (!isActiveDeckEvent(event)) return;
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
  syncTrayState();
}

function onDurationChange(event) {
  if (!isActiveDeckEvent(event)) return;
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    duration = audio.duration;
    if (!state.seeking) ui.updateProgress(pendingSeek ?? audio.currentTime ?? 0, duration);
  }
}

function onTimeUpdate(event) {
  if (!isActiveDeckEvent(event)) return;
  if (state.seeking || !currentTrack()) return;
  if (state.isPlaying) {
    ensureHistorySession();
    flushHistoryProgress();
  }
  const position = audio.currentTime || 0;
  state.config.position = position;
  ui.updateProgress(position, effectiveDuration());
  syncLyricsToTime();
  syncTrayState();
  maybeStartCrossfade();

  const now = Date.now();
  if (state.isPlaying && now - lastPeriodicSave > 5000) {
    lastPeriodicSave = now;
    syncMediaPlayback();
    saveConfigSoon();
  }
}

function onPlay(event) {
  if (!isActiveDeckEvent(event)) return;
  state.isPlaying = true;
  ensureHistorySession();
  ui.updatePlayButtons(true);
  ui.syncPlayingState(currentId(), true);
  visualizer.setPlaying(true);
  syncMediaPlayback();
  syncTrayState();
  saveConfigSoon();
}

function onPause(event) {
  if (!isActiveDeckEvent(event)) return;
  state.isPlaying = false;
  checkpointHistorySession();
  ui.updatePlayButtons(false);
  ui.syncPlayingState(currentId(), false);
  visualizer.setPlaying(false);
  if (currentTrack() && audio.dataset.trackId === currentId()) {
    state.config.position = audio.currentTime || 0;
    saveConfigSoon();
  }
  syncMediaPlayback();
  syncTrayState();
}

function onAudioError(event) {
  if (!isActiveDeckEvent(event)) return;
  if (!audio.error || !audio.dataset.trackId) return;
  const track = currentTrack();
  ui.showToast(`Не удалось открыть файл${track ? ` «${track.title}»` : ""}`, "error");
  state.isPlaying = false;
  ui.updatePlayButtons(false);
  ui.syncPlayingState(currentId(), false);
  visualizer.setPlaying(false);
}

function onEnded(event) {
  if (!isActiveDeckEvent(event)) return;
  flushHistoryProgress();
  void finalizeHistorySession(true);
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
}

/* ==========================================================================
   Library loading / scanning
   ========================================================================== */

function resetPlaybackState({ clearSaved = true } = {}) {
  finalizeHistorySession(false);
  engine.stopAll();
  audio = engine.activeAudio;
  state.currentIndex = -1;
  duration = 0;
  pendingSeek = null;
  state.isPlaying = false;
  state.seeking = false;
  state.seekPreview = 0;
  applyNormalization(null);
  updateTrayTooltipFor(null);
  resetLyricsForTrack(null);

  ui.updateNowPlaying(null);
  ui.updatePlayButtons(false);
  ui.syncPlayingState(null, false);
  syncLibraryActionButtons();
  ui.updateProgress(0, 0);
  visualizer.setPlaying(false);
  syncMediaMetadata(null);
  syncMediaPlayback();
  syncTrayState();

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

  // Favourites, queue entries and selection that no longer exist are dropped.
  state.favorites = new Set([...state.favorites].filter((id) => state.trackIndex.has(id)));
  state.config.favorites = [...state.favorites];
  state.queue = state.queue.filter((id) => state.trackIndex.has(id));
  state.selection = new Set([...state.selection].filter((id) => state.trackIndex.has(id)));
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
  renderQueue();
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

async function refreshLibrary({ auto = false, silent = false } = {}) {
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
      if (!silent) {
        ui.showToast(`Библиотека обновлена автоматически: ${tracksLabel(result.tracks.length)}`, "info");
      }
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
  // A tag write performed by the app itself changes the folder signature; its
  // watcher event must not rescan and replace the freshly merged track (which
  // would drop a cover preserved by the tag editor).
  if (performance.now() < skipAutoRefreshUntil) {
    skipAutoRefreshUntil = 0;
    return;
  }
  if (state.loading) {
    window.clearTimeout(autoRefreshRetry);
    autoRefreshRetry = window.setTimeout(() => void handleLibraryChanged(), 1500);
    return;
  }
  const silent = autoRefreshSilentOnce;
  autoRefreshSilentOnce = false;
  await refreshLibrary({ auto: true, silent });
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
   Selection, track context menu, deletion and confirmation dialog
   ========================================================================== */

function focusTrackRow(id) {
  if (!id) return;
  for (const row of ui.els.trackList.children) {
    if (row.dataset.id === id) {
      row.focus();
      return;
    }
  }
}

function clearSelection({ render = true } = {}) {
  if (state.selection.size === 0) {
    selectionAnchorId = null;
    return;
  }
  state.selection = new Set();
  selectionAnchorId = null;
  if (render) renderLibrary({ preserveScroll: true });
}

/** Selected ids in library order. */
function selectedIds() {
  return state.tracks.filter((track) => state.selection.has(track.id)).map((track) => track.id);
}

function closeTrackMenu({ restoreFocus = false } = {}) {
  const id = contextTrackIds[0] ?? null;
  contextTrackIds = [];
  ui.els.trackList
    .querySelectorAll(".is-context-target")
    .forEach((row) => row.classList.remove("is-context-target"));
  if (ui.els.trackMenu.hidden) return;
  ui.hideTrackMenu();
  if (restoreFocus) focusTrackRow(id);
}

function openTrackMenuForRow(row, x, y) {
  const id = row?.dataset.id;
  if (!id || !state.trackIndex.has(id)) return;
  setSettingsOpen(false);
  setEqOpen(false);
  setQueueOpen(false);
  closeLyrics();
  closeTrackMenu();
  const ids =
    state.selection.has(id) && state.selection.size > 1 ? selectedIds() : [id];
  contextTrackIds = ids;
  for (const rowEl of ui.els.trackList.children) {
    if (ids.includes(rowEl.dataset.id)) rowEl.classList.add("is-context-target");
  }
  const allFavorite = ids.every((trackId) => state.favorites.has(trackId));
  ui.prepareTrackMenu({
    canReveal: ids.length === 1,
    canEdit: ids.length === 1,
    allFavorite,
    deleteCount: ids.length,
  });
  ui.showTrackMenu(x, y);
  ui.focusTrackMenuItem(0);
}

async function revealTrackById(id) {
  const index = state.trackIndex.get(id);
  const track = index != null ? state.tracks[index] : null;
  if (!track) return;
  try {
    await api.revealTrack(track.path);
  } catch (err) {
    ui.showToast(errorText(err), "error");
  }
}

function toggleFavoriteMany(ids, force) {
  const valid = validQueueIds(ids);
  if (valid.length === 0) return;
  for (const id of valid) {
    const shouldAdd =
      typeof force === "boolean" ? force : !state.favorites.has(id);
    if (shouldAdd) state.favorites.add(id);
    else state.favorites.delete(id);
  }
  state.config.favorites = [...state.favorites];
  renderLibrary({ preserveScroll: true });
  saveConfigSoon();
}

function trackLabel(track) {
  return track?.title || track?.fileName || "Без названия";
}

function openDeleteConfirm(ids) {
  const list = (Array.isArray(ids) ? ids : [ids])
    .map((id) => {
      const index = state.trackIndex.get(id);
      return index != null ? state.tracks[index] : null;
    })
    .filter(Boolean);
  if (list.length === 0) return;
  closeTrackMenu();
  confirmFocusId = list[0].id;
  confirmAction = { type: "delete-tracks", ids: list.map((track) => track.id) };
  if (list.length === 1) {
    const track = list[0];
    ui.openConfirmDialog({
      title: "Удалить трек?",
      text: `Файл трека «${trackLabel(track)}» будет перемещён в корзину Windows и удалён из библиотеки:`,
      path: track.path,
      confirmLabel: "Удалить",
      busyLabel: "Удаление…",
    });
  } else {
    const names = list.slice(0, 6).map((track) => track.fileName || track.path);
    const more = list.length - names.length;
    ui.openConfirmDialog({
      title: `Удалить выбранные треки (${list.length})?`,
      text: `Файлы будут перемещены в корзину Windows и удалены из библиотеки:`,
      path: `${names.join("\n")}${more > 0 ? `\n…и ещё ${more}` : ""}`,
      confirmLabel: "Удалить",
      busyLabel: "Удаление…",
    });
  }
}

function openClearHistoryConfirm() {
  confirmFocusId = null;
  confirmAction = { type: "clear-history" };
  ui.openConfirmDialog({
    title: "Очистить историю?",
    text: "Все записи о прослушиваниях будут удалены. Это действие нельзя отменить.",
    path: "",
    confirmLabel: "Очистить",
    busyLabel: "Очистка…",
  });
}

function closeConfirmDialog({ restoreFocus = false } = {}) {
  if (confirmBusy) return;
  const focusId = confirmFocusId;
  confirmFocusId = null;
  confirmAction = null;
  ui.closeConfirmDialog();
  if (restoreFocus) focusTrackRow(focusId);
}

/**
 * Remove deleted tracks from the in-memory library. When the playing track
 * was deleted, its replacement (the next row, or the previous one at the end
 * of the list) is loaded, continuing playback if it was playing.
 */
function removeTracksFromLibrary(ids, { deletedIndex, wasCurrent, wasPlaying }) {
  const removeSet = new Set(ids);
  const previousCurrentId = wasCurrent ? null : currentId();
  state.tracks = state.tracks.filter((track) => !removeSet.has(track.id));
  state.trackIndex = new Map(state.tracks.map((track, index) => [track.id, index]));
  for (const id of removeSet) {
    state.favorites.delete(id);
  }
  state.queue = state.queue.filter((id) => !removeSet.has(id));
  state.selection = new Set([...state.selection].filter((id) => !removeSet.has(id)));
  state.config.favorites = [...state.favorites];
  state.config.trackOrder = state.tracks.map((track) => track.id);
  shuffleBag = [];

  if (wasCurrent) {
    state.currentIndex = -1;
    if (state.tracks.length > 0) {
      const nextIndex = clamp(deletedIndex, 0, state.tracks.length - 1);
      if (state.config.shuffle) refillShuffleBag(nextIndex);
      void loadTrack(nextIndex, { autoplay: wasPlaying, startAt: 0 });
    } else if (sleepTimer?.mode === "end") {
      clearSleepTimer();
    }
  } else if (previousCurrentId && state.trackIndex.has(previousCurrentId)) {
    state.currentIndex = state.trackIndex.get(previousCurrentId);
    if (state.config.shuffle) refillShuffleBag(state.currentIndex);
  } else {
    state.currentIndex = -1;
  }

  renderLibrary({ preserveScroll: true });
  renderQueue();
  updateLibraryChrome();
  saveConfigSoon();
}

async function confirmDeleteTracks() {
  if (confirmBusy || confirmAction?.type !== "delete-tracks") return;
  const ids = confirmAction.ids.filter((id) => state.trackIndex.has(id));
  if (ids.length === 0) {
    closeConfirmDialog();
    return;
  }
  const tracks = ids
    .map((id) => state.tracks[state.trackIndex.get(id)])
    .filter(Boolean);
  const indices = ids
    .map((id) => state.trackIndex.get(id))
    .filter((value) => value != null);
  const deletedIndex = indices.length > 0 ? Math.min(...indices) : 0;
  const current = currentId();
  const wasCurrent = current != null && ids.includes(current);
  const wasPlaying = wasCurrent && state.isPlaying;

  confirmBusy = true;
  ui.setConfirmBusy(true);
  if (wasCurrent) {
    // Release the <audio> file handle before the file is moved to the bin.
    resetPlaybackState({ clearSaved: true });
  } else {
    // A deck may still hold one of the files (e.g. the outgoing side of a
    // running crossfade); unload it so Windows does not block the delete.
    for (const track of tracks) engine.releaseTrack(track.id);
  }

  const removed = [];
  const failed = [];
  for (const track of tracks) {
    try {
      await api.deleteTrack(track.path);
      removed.push(track.id);
    } catch (err) {
      failed.push({ track, error: errorText(err) });
    }
  }

  confirmBusy = false;
  confirmAction = null;
  ui.closeConfirmDialog();

  if (removed.length > 0) {
    // The library is updated locally right away; skip the toast for the watcher
    // rescan that this deletion triggers, while still keeping it in sync.
    if (state.config.autoRefresh) autoRefreshSilentOnce = true;
    const currentRemoved = wasCurrent && removed.includes(current);
    removeTracksFromLibrary(removed, {
      deletedIndex,
      wasCurrent: currentRemoved,
      wasPlaying: currentRemoved && wasPlaying,
    });
    ui.showToast(
      removed.length === 1
        ? `Трек «${trackLabel(tracks.find((track) => track.id === removed[0]))}» удалён (перемещён в корзину)`
        : `Удалено треков: ${removed.length} (перемещены в корзину)`,
      "success",
    );
  }

  if (failed.length > 0) {
    const first = failed[0];
    ui.showToast(
      failed.length === 1
        ? `Не удалось удалить трек «${trackLabel(first.track)}»: ${first.error}`
        : `Не удалось удалить треков: ${failed.length}. ${first.error}`,
      "error",
    );
    if (wasCurrent && !removed.includes(current)) {
      // The current track could not be deleted: reload it in the player.
      const currentIndex = state.trackIndex.get(current);
      if (currentIndex != null) {
        void loadTrack(currentIndex, { autoplay: wasPlaying, startAt: 0 });
      }
    }
  }
}

async function confirmClearHistory() {
  if (confirmBusy || confirmAction?.type !== "clear-history") return;
  confirmBusy = true;
  ui.setConfirmBusy(true);
  try {
    await api.clearHistory();
    state.history = [];
    confirmBusy = false;
    confirmAction = null;
    ui.closeConfirmDialog();
    renderStats();
    ui.showToast("История прослушиваний очищена", "success");
  } catch (err) {
    confirmBusy = false;
    ui.setConfirmBusy(false);
    ui.showToast(`Не удалось очистить историю: ${errorText(err)}`, "error");
  }
}

function confirmCurrentAction() {
  if (!confirmAction) return;
  if (confirmAction.type === "delete-tracks") void confirmDeleteTracks();
  else if (confirmAction.type === "clear-history") void confirmClearHistory();
}

/* ==========================================================================
   Tag editor (title / artist / album / cover via lofty)
   ========================================================================== */

function openTagEditor(id) {
  const index = state.trackIndex.get(id);
  const track = index != null ? state.tracks[index] : null;
  if (!track) return;
  closeTrackMenu();
  tagEditingId = track.id;
  tagCoverPath = null;
  tagBusy = false;
  tagFocusId = track.id;
  ui.openTagDialog({
    fileName: track.fileName || basename(track.path),
    title: track.title || "",
    artist: track.artist || "",
    album: track.album || "",
    cover: track.cover || null,
  });
}

function closeTagDialog({ restoreFocus = false } = {}) {
  if (tagBusy) return;
  const focusId = tagFocusId;
  tagEditingId = null;
  tagCoverPath = null;
  tagFocusId = null;
  ui.closeTagDialog();
  if (restoreFocus) focusTrackRow(focusId);
}

async function pickTagCover() {
  if (tagBusy || !isTauri || tagEditingId == null) return;
  try {
    const selected = await api.openFileDialog({
      title: "Выбрать обложку",
      multiple: false,
      directory: false,
      filters: [{ name: "Изображения", extensions: ["jpg", "jpeg", "png", "webp"] }],
    });
    const path = Array.isArray(selected) ? selected[0] : selected;
    if (typeof path !== "string" || !path) return;
    if (tagEditingId == null) return;
    tagCoverPath = path;
    ui.setTagNote("");
    try {
      const preview = await api.previewCover(path);
      if (tagEditingId == null || tagCoverPath !== path) return;
      ui.setTagCoverPreview(preview, `Новая обложка: ${basename(path)}`);
    } catch {
      // Unreadable/unsupported image: keep the preview placeholder, the
      // backend validates the file again when saving.
      if (tagEditingId == null || tagCoverPath !== path) return;
      ui.setTagCoverPreview(null, `Новая обложка: ${basename(path)}`);
    }
  } catch (err) {
    ui.showToast(`Не удалось открыть диалог выбора файла: ${errorText(err)}`, "error");
  }
}

async function saveTagDialog() {
  if (tagBusy || tagEditingId == null) return;
  const index = state.trackIndex.get(tagEditingId);
  const track = index != null ? state.tracks[index] : null;
  if (!track) {
    closeTagDialog();
    return;
  }
  const title = ui.els.tagTitle.value.trim();
  const artist = ui.els.tagArtist.value.trim();
  const album = ui.els.tagAlbum.value.trim();
  if (!title) {
    ui.setTagNote("Название не может быть пустым", "error");
    ui.els.tagTitle.focus();
    return;
  }

  // Windows keeps a file locked while a media element has it loaded, so any
  // deck holding this track is paused and unloaded before rewriting the tags.
  let resumePosition = 0;
  let resumePlaying = false;
  let needsReload = false;
  const loadedInActive = audio.dataset.trackId === track.id;
  const loadedInAny = engine.decks.some((deck) => deck.el.dataset.trackId === track.id);
  if (loadedInAny) {
    if (engine.crossfading) engine.cancelCrossfade();
    audio = engine.activeAudio;
    if (loadedInActive) {
      resumePosition = audio.currentTime || state.config.position || 0;
      resumePlaying = state.isPlaying;
      needsReload = true;
      if (!audio.paused) audio.pause();
    }
    engine.releaseTrack(track.id);
  }

  tagBusy = true;
  ui.setTagBusy(true);
  ui.setTagNote("");

  let updated = null;
  let error = null;
  try {
    updated = await api.updateTrackTags(track.path, title, artist, album, tagCoverPath);
  } catch (err) {
    error = err;
  }

  if (error) {
    tagBusy = false;
    ui.setTagBusy(false);
    ui.setTagNote(errorText(error), "error");
    ui.showToast(`Не удалось сохранить теги: ${errorText(error)}`, "error");
    if (needsReload) {
      await loadTrack(index, { autoplay: resumePlaying, startAt: resumePosition });
    }
    return;
  }

  const next = { ...track, ...(updated && typeof updated === "object" ? updated : {}) };
  next.id = track.id;
  next.path = track.path;
  next.fileName = next.fileName || track.fileName;
  // Keep the previous (e.g. online) cover when the file still has none and no
  // new image was chosen; a chosen image is returned embedded in `updated`.
  if (!next.cover && !tagCoverPath && track.cover) next.cover = track.cover;
  state.tracks[index] = next;
  // Our own tag write changes the folder signature; skip the watcher rescan it
  // triggers so the merged track (and preserved cover) is not overwritten.
  skipAutoRefreshUntil = performance.now() + 6000;

  tagBusy = false;
  tagEditingId = null;
  tagCoverPath = null;
  tagFocusId = null;
  ui.closeTagDialog();

  renderLibrary({ preserveScroll: true });
  focusTrackRow(track.id);
  renderQueue();
  updateLibraryChrome();
  saveConfigSoon();

  if (state.currentIndex === index) {
    if (needsReload) {
      await loadTrack(index, { autoplay: resumePlaying, startAt: resumePosition });
    } else {
      ui.updateNowPlaying(next);
      syncMediaMetadata(next);
      updateTrayTooltipFor(next);
      resetLyricsForTrack(next);
    }
  }
  ui.showToast("Теги сохранены", "success");
}

/* ==========================================================================
   Statistics dialog
   ========================================================================== */

async function reloadHistory() {
  if (!isTauri) return;
  try {
    const entries = await api.getHistory();
    state.history = Array.isArray(entries) ? entries : [];
  } catch (err) {
    console.warn("get_history failed", err);
  }
  if (statsOpen) renderStats();
}

function statsSubtitleText() {
  const count = state.history.length;
  if (count === 0) {
    return "Прослушивания сохраняются локально на этом компьютере";
  }
  const total = state.history.reduce(
    (sum, entry) => sum + (Number.isFinite(entry.listened) ? Math.max(0, entry.listened) : 0),
    0,
  );
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  const timeText = hours > 0 ? `${hours} ч ${minutes} мин` : `${minutes} мин`;
  return `Всего: ${count} ${pluralRu(count, "прослушивание", "прослушивания", "прослушиваний")} · ${timeText}`;
}

function renderStats() {
  if (!statsOpen) return;
  ui.updateStatsControls({ tab: state.statsTab, period: state.statsPeriod });
  ui.els.statsSubtitle.textContent = statsSubtitleText();
  if (state.statsTab === "history") {
    ui.renderStatsBody(renderHistory(state.history, state.statsPeriod));
    return;
  }
  const stats = computeStats(state.history, state.statsPeriod);
  const libraryById = new Map(state.tracks.map((track) => [track.id, track]));
  ui.renderStatsBody(renderOverview(stats, { libraryById }));
}

async function openStats(tab) {
  if (state.config.compact) return;
  setSettingsOpen(false);
  setEqOpen(false);
  setQueueOpen(false);
  closeLyrics();
  closeTrackMenu();
  if (tab === "overview" || tab === "history") state.statsTab = tab;
  statsOpen = true;
  ui.setStatsOpen(true);
  renderStats();
  await reloadHistory();
}

function closeStats() {
  if (!statsOpen) return;
  statsOpen = false;
  ui.setStatsOpen(false);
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
  flushHistoryProgress();
  await Promise.all([finalizeHistorySession(false), flushSave()]);
  try {
    await api.quitApp();
  } catch (err) {
    console.error("quit_app failed", err);
  }
}

/* --------------------------------------------------------------------------
   Remembering the normal window size and position
   -------------------------------------------------------------------------- */

/** Read the current normal-window bounds and store them in the config. */
async function captureWindowBounds() {
  const win = api.currentWindow();
  if (!win || state.config.compact || applyingCompact) return false;
  if (state.isFullscreen || state.isMaximized) return false;
  try {
    const [position, size, scale] = await Promise.all([
      win.outerPosition(),
      win.innerSize(),
      win.scaleFactor(),
    ]);
    const factor = Math.max(Number(scale) || 1, 0.1);
    const x = Math.round(Number(position?.x));
    const y = Math.round(Number(position?.y));
    const width = Math.round(Number(size?.width) / factor);
    const height = Math.round(Number(size?.height) / factor);
    if (![x, y, width, height].every(Number.isFinite)) return false;
    const nextWidth = clamp(width, WINDOW_MIN_WIDTH, WINDOW_MAX_SIZE);
    const nextHeight = clamp(height, WINDOW_MIN_HEIGHT, WINDOW_MAX_SIZE);
    const changed =
      state.config.windowX !== x ||
      state.config.windowY !== y ||
      state.config.windowWidth !== nextWidth ||
      state.config.windowHeight !== nextHeight;
    state.config.windowX = x;
    state.config.windowY = y;
    state.config.windowWidth = nextWidth;
    state.config.windowHeight = nextHeight;
    return changed;
  } catch (err) {
    console.warn("captureWindowBounds failed", err);
    return false;
  }
}

/** Debounced bounds capture for move/resize events. */
function scheduleSaveWindowBounds() {
  if (!configLoaded) return;
  if (state.config.compact || applyingCompact || state.isFullscreen) return;
  window.clearTimeout(boundsSaveTimer);
  boundsSaveTimer = window.setTimeout(async () => {
    boundsSaveTimer = 0;
    if (await captureWindowBounds()) saveConfigSoon();
  }, 450);
}

/** Capture bounds right away (before switching into compact mode). */
async function saveWindowBoundsNow() {
  window.clearTimeout(boundsSaveTimer);
  boundsSaveTimer = 0;
  if (await captureWindowBounds()) saveConfigSoon();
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
    if (compact) {
      await saveWindowBoundsNow();
      setSettingsOpen(false);
      setEqOpen(false);
      setQueueOpen(false);
      closeLyrics();
      closeStats();
      closeTrackMenu();
    }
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
      if (!audio.paused) pauseActiveDeck();
      break;
    case "stop":
      pauseActiveDeck();
      seekTo(0);
      syncMediaPlayback();
      break;
    case "next":
      await nextTrack();
      break;
    case "prev":
      await prevTrack();
      break;
    case "mute":
      toggleMute();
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
  if (settingsOpen) {
    closeTrackMenu();
    setEqOpen(false);
    setQueueOpen(false);
    closeLyrics();
    ui.setUpdateStatus("");
  }
  ui.setSettingsOpen(settingsOpen);
  if (settingsOpen) {
    void syncAutostartFromOS();
    void syncExplorerFromOS();
  }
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

async function syncExplorerFromOS() {
  if (!isTauri) return;
  try {
    const enabled = await api.getExplorerIntegration();
    ui.updateExplorerUI(Boolean(enabled));
  } catch (err) {
    console.warn("get_explorer_integration failed", err);
  }
}

async function changeExplorerIntegration(enabled) {
  if (!isTauri) return;
  ui.els.switchExplorer.disabled = true;
  try {
    const actual = Boolean(await api.setExplorerIntegration(enabled));
    ui.updateExplorerUI(actual);
    ui.showToast(
      actual
        ? "Пункт «Открыть в MiscPlayer» добавлен в меню Проводника"
        : "Пункт «Открыть в MiscPlayer» убран из меню Проводника",
      "success",
    );
  } catch (err) {
    ui.showToast(errorText(err), "error");
    void syncExplorerFromOS();
  } finally {
    ui.els.switchExplorer.disabled = false;
  }
}

function changeNormalization(enabled) {
  state.config.normalizeVolume = Boolean(enabled);
  ui.updateNormalizeUI(state.config.normalizeVolume);
  applyNormalization(currentTrack());
  saveConfigSoon();
  if (state.config.normalizeVolume) {
    const track = currentTrack();
    const tagged = track && (Number.isFinite(track.replayGain) || Number.isFinite(track.replayPeak));
    ui.showToast(
      tagged
        ? "Нормализация громкости включена"
        : "Нормализация громкости включена: у текущего трека нет тегов ReplayGain",
      "info",
    );
  }
}

/** Change the crossfade duration (0..12 s); takes effect on the next transition. */
function changeCrossfade(seconds, { persist = true } = {}) {
  const next = clamp(Math.round(Number(seconds) || 0), 0, 12);
  state.config.crossfadeSec = next;
  ui.updateCrossfadeUI(next);
  if (persist) saveConfigSoon();
}

let updateCheckBusy = false;

async function checkForUpdates() {
  if (!isTauri || updateCheckBusy) return;
  updateCheckBusy = true;
  ui.setUpdateBusy(true);
  ui.setUpdateStatus("Проверяем обновления…");
  try {
    const info = await api.checkForUpdates();
    const latest = info?.latestVersion || "";
    const current = info?.currentVersion || "";
    if (info?.hasUpdate) {
      ui.setUpdateStatus(
        `Доступна версия ${latest} (у вас ${current}). Открываем страницу релиза…`,
        "success",
      );
      ui.showToast(`Доступна новая версия MiscPlayer ${latest}`, "success");
      if (info.url) {
        try {
          await api.openExternalUrl(info.url);
        } catch (err) {
          ui.setUpdateStatus(`Доступна версия ${latest}, но не удалось открыть ссылку: ${errorText(err)}`, "error");
        }
      }
    } else {
      ui.setUpdateStatus(`У вас последняя версия (${current || latest})`, "success");
      ui.showToast("Обновлений нет — установлена последняя версия", "info");
    }
  } catch (err) {
    ui.setUpdateStatus(errorText(err), "error");
    ui.showToast(errorText(err), "error");
  } finally {
    updateCheckBusy = false;
    ui.setUpdateBusy(false);
  }
}

async function openDataFolder() {
  if (!isTauri) return;
  try {
    await api.openDataFolder();
  } catch (err) {
    ui.showToast(errorText(err), "error");
  }
}

/** Export the currently visible tracks (filter/search applied) to an M3U8 file. */
async function exportPlaylist() {
  if (!isTauri) return;
  const visible = getVisibleTracks().map(({ track }) => track);
  if (visible.length === 0) {
    ui.showToast("Нет треков для экспорта", "info");
    return;
  }
  const folderName = (state.folder || "MiscPlayer").split(/[\\/]/).filter(Boolean).pop() || "MiscPlayer";
  let path = null;
  try {
    path = await api.saveFileDialog({
      title: "Сохранить плейлист",
      defaultPath: `${folderName}.m3u8`,
      filters: [{ name: "Плейлист M3U8", extensions: ["m3u8", "m3u"] }],
    });
  } catch (err) {
    ui.showToast(`Не удалось открыть диалог сохранения: ${errorText(err)}`, "error");
    return;
  }
  if (!path) return;
  const payload = visible.map((track) => ({
    path: track.path,
    title: track.title || "",
    artist: track.artist || "",
    duration: Number.isFinite(track.duration) ? track.duration : 0,
  }));
  try {
    await api.exportM3u(String(path), payload);
    ui.showToast(
      `Плейлист сохранён: ${visible.length} ${pluralRu(visible.length, "трек", "трека", "треков")}`,
      "success",
    );
  } catch (err) {
    ui.showToast(`Не удалось сохранить плейлист: ${errorText(err)}`, "error");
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
      pauseActiveDeck();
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
  if (open) {
    setSettingsOpen(false);
    setQueueOpen(false);
    closeLyrics();
    closeTrackMenu();
  }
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
  attachSlider(ui.els.crossfadeSlider, {
    step: 1 / 12,
    onInput: (fraction) => changeCrossfade(fraction * 12, { persist: false }),
    onCommit: (fraction) => changeCrossfade(fraction * 12, { persist: true }),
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

  // The confirmation dialog is modal: block global shortcuts, keep Tab
  // inside the two buttons, Escape cancels.
  if (!ui.els.confirmDialog.hidden) {
    if (event.code === "Escape" && !confirmBusy) {
      event.preventDefault();
      closeConfirmDialog({ restoreFocus: true });
    } else if (event.key === "Tab") {
      event.preventDefault();
      const next =
        document.activeElement === ui.els.btnConfirmOk
          ? ui.els.btnConfirmCancel
          : ui.els.btnConfirmOk;
      if (!next.disabled) next.focus();
    }
    return;
  }

  // The tag editor dialog is modal: block global shortcuts, trap Tab inside
  // its fields/buttons and close on Escape unless a save is in progress.
  if (!ui.els.tagDialog.hidden) {
    if (event.code === "Escape" && !tagBusy) {
      event.preventDefault();
      closeTagDialog({ restoreFocus: true });
    } else if (event.key === "Tab") {
      const focusable = [
        ...ui.els.tagDialog.querySelectorAll("input:not([disabled]), button:not([disabled])"),
      ].filter((el) => !el.hidden && el.offsetParent !== null);
      if (focusable.length === 0) return;
      event.preventDefault();
      const current = focusable.indexOf(document.activeElement);
      const nextIndex = event.shiftKey
        ? (current - 1 + focusable.length) % focusable.length
        : (current + 1) % focusable.length;
      focusable[nextIndex].focus();
    }
    return;
  }

  // The statistics dialog is modal as well: Escape closes it, all player
  // shortcuts are blocked while it is open.
  if (statsOpen) {
    if (event.code === "Escape") {
      event.preventDefault();
      closeStats();
    }
    return;
  }

  // The track context menu handles its own keys; Escape closes it.
  if (!ui.els.trackMenu.hidden) {
    if (event.code === "Escape") {
      event.preventDefault();
      closeTrackMenu({ restoreFocus: true });
    }
    return;
  }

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
    if (queueOpen) {
      event.preventDefault();
      setQueueOpen(false);
      return;
    }
    if (lyricsOpen) {
      event.preventDefault();
      closeLyrics();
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
      else if (queueOpen) setQueueOpen(false);
      else if (lyricsOpen) closeLyrics();
      else if (eqUI?.isOpen) setEqOpen(false);
      else if (state.selection.size > 0) clearSelection();
      else if (state.isFullscreen) void setFullscreen(false);
      break;
    default:
      break;
  }
}

/* --------------------------------------------------------------------------
   Track list drag-and-drop reordering (pointer events)
   -------------------------------------------------------------------------- */

let dragId = null;
let dragRow = null;
let dragActive = false;
let dragStart = { x: 0, y: 0 };
let dragTarget = null; // { id, after }
const dragPointer = { x: 0, y: 0 };
let dragScrollRaf = 0;

// Auto-scroll while dragging a track near the top/bottom edge of the list.
const DRAG_SCROLL_EDGE = 56;
const DRAG_SCROLL_MAX_STEP = 18;
const DRAG_THRESHOLD = 4;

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

function detachDragListeners() {
  window.removeEventListener("pointermove", onTrackPointerMove);
  window.removeEventListener("pointerup", onTrackPointerUp);
  window.removeEventListener("pointercancel", onTrackPointerCancel);
}

function endTrackDrag() {
  stopDragAutoScroll();
  detachDragListeners();
  dragRow?.classList.remove("is-dragging");
  dragRow = null;
  dragId = null;
  dragActive = false;
  dragTarget = null;
  clearDropIndicators();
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

function updateDragTarget(x, y) {
  if (!dragId) return;
  const row = rowAtPoint(x, y);
  // Hovering over the source row keeps the last valid target (no flicker).
  if (row && row.dataset.id === dragId) return;
  if (!row) {
    dragTarget = null;
    clearDropIndicators();
    return;
  }
  const after = dropPlacement(row, y);
  if (dragTarget && dragTarget.id === row.dataset.id && dragTarget.after === after) return;
  clearDropIndicators();
  row.classList.add(after ? "is-drop-after" : "is-drop-before");
  dragTarget = { id: row.dataset.id, after };
}

function startDragAutoScroll() {
  if (!dragScrollRaf) dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
}

function stepDragAutoScroll() {
  dragScrollRaf = 0;
  if (!dragId || !dragActive) return;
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
      clearDropIndicators();
      dragTarget = null;
      updateDragTarget(x, y);
    }
  }
  dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
}

function onTrackPointerDown(event) {
  if (event.button !== 0 || !canReorderTracks()) return;
  const grip = event.target.closest?.(".track__grip");
  if (!grip) return;
  const row = grip.closest(".track");
  if (!row || !ui.els.trackList.contains(row)) return;
  event.preventDefault();
  endTrackDrag();
  dragId = row.dataset.id;
  dragRow = row;
  dragActive = false;
  dragTarget = null;
  dragStart = { x: event.clientX, y: event.clientY };
  dragPointer.x = event.clientX;
  dragPointer.y = event.clientY;
  window.addEventListener("pointermove", onTrackPointerMove);
  window.addEventListener("pointerup", onTrackPointerUp);
  window.addEventListener("pointercancel", onTrackPointerCancel);
}

function onTrackPointerMove(event) {
  if (!dragId) return;
  dragPointer.x = event.clientX;
  dragPointer.y = event.clientY;
  if (!dragActive) {
    const distance = Math.hypot(event.clientX - dragStart.x, event.clientY - dragStart.y);
    if (distance < DRAG_THRESHOLD) return;
    dragActive = true;
    dragRow?.classList.add("is-dragging");
    closeTrackMenu();
    startDragAutoScroll();
  }
  event.preventDefault();
  updateDragTarget(event.clientX, event.clientY);
}

function onTrackPointerUp(event) {
  if (!dragId) return;
  if (dragActive) updateDragTarget(event.clientX, event.clientY);
  const wasActive = dragActive;
  const sourceId = dragId;
  const target = dragTarget;
  endTrackDrag();
  if (wasActive) {
    suppressRowClickUntil = performance.now() + 250;
    if (target && sourceId && target.id && target.id !== sourceId) {
      moveTrack(sourceId, target.id, target.after);
    }
  }
}

function onTrackPointerCancel() {
  endTrackDrag();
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
  ui.els.btnStats.addEventListener("click", (event) => {
    event.stopPropagation();
    if (statsOpen) closeStats();
    else void openStats();
  });
  ui.els.switchAutostart.addEventListener("change", () => {
    void changeAutostart(ui.els.switchAutostart.checked);
  });
  ui.els.switchAutoRefresh.addEventListener("change", () => {
    state.config.autoRefresh = ui.els.switchAutoRefresh.checked;
    ui.updateAutoRefreshUI(state.config.autoRefresh);
    saveConfigSoon();
  });
  ui.els.switchNormalize.addEventListener("change", () => {
    changeNormalization(ui.els.switchNormalize.checked);
  });
  ui.els.switchExplorer.addEventListener("change", () => {
    void changeExplorerIntegration(ui.els.switchExplorer.checked);
  });
  ui.els.btnCheckUpdates.addEventListener("click", () => void checkForUpdates());
  ui.els.btnOpenDataFolder.addEventListener("click", () => void openDataFolder());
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
    if (state.selection.size > 0) clearSelection({ render: false });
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
  ui.els.trackList.addEventListener("pointerdown", onTrackPointerDown);
  ui.els.trackList.addEventListener("click", (event) => {
    const row = event.target.closest(".track");
    if (!row) return;
    if (event.target.closest(".track__grip")) return;
    if (performance.now() < suppressRowClickUntil) return;
    const id = row.dataset.id;
    if (event.target.closest('[data-action="favorite"]')) {
      toggleFavorite(id);
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      if (state.selection.has(id)) state.selection.delete(id);
      else state.selection.add(id);
      selectionAnchorId = id;
      renderLibrary({ preserveScroll: true });
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      const visible = getVisibleTracks().map(({ track }) => track.id);
      const anchor = visible.includes(selectionAnchorId) ? selectionAnchorId : id;
      const from = visible.indexOf(anchor);
      const to = visible.indexOf(id);
      if (from >= 0 && to >= 0) {
        const [start, end] = from <= to ? [from, to] : [to, from];
        if (!event.ctrlKey && !event.metaKey) state.selection = new Set();
        for (let i = start; i <= end; i++) state.selection.add(visible[i]);
      } else {
        state.selection.add(id);
      }
      selectionAnchorId = id;
      renderLibrary({ preserveScroll: true });
      return;
    }
    const index = Number(row.dataset.index);
    if (state.selection.size > 0) clearSelection({ render: true });
    selectionAnchorId = id;
    void handleRowActivate(index);
  });
  ui.els.trackList.addEventListener("contextmenu", (event) => {
    const row = event.target.closest(".track");
    if (!row) {
      closeTrackMenu();
      return;
    }
    event.preventDefault();
    openTrackMenuForRow(row, event.clientX, event.clientY);
  });
  ui.els.trackList.addEventListener("keydown", (event) => {
    const row = event.target.closest(".track");
    if (!row) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      openTrackMenuForRow(
        row,
        rect.left + Math.min(240, rect.width * 0.45),
        rect.bottom - 6,
      );
      return;
    }
    if (event.key !== "Enter") return;
    if (event.target.closest("button")) return; // native button activation
    event.preventDefault();
    void handleRowActivate(Number(row.dataset.index));
  });

  // Sortable column headers
  ui.els.listHead.addEventListener("click", (event) => {
    const button = event.target.closest("[data-sort]");
    if (button) applySort(button.dataset.sort);
  });
  ui.els.btnRevealCurrent.addEventListener("click", revealCurrentTrack);
  ui.els.btnExportM3u.addEventListener("click", () => void exportPlaylist());

  // Multi-selection action bar
  ui.els.btnSelectionFav.addEventListener("click", () => {
    const ids = selectedIds();
    if (ids.length === 0) return;
    const allFavorite = ids.every((id) => state.favorites.has(id));
    toggleFavoriteMany(ids, !allFavorite);
  });
  ui.els.btnSelectionQueue.addEventListener("click", () => {
    addToQueue(selectedIds());
  });
  ui.els.btnSelectionDelete.addEventListener("click", () => {
    openDeleteConfirm(selectedIds());
  });
  ui.els.btnSelectionClear.addEventListener("click", () => clearSelection());

  // Play queue popover
  ui.els.btnQueue.addEventListener("click", (event) => {
    event.stopPropagation();
    setQueueOpen(!queueOpen);
  });
  ui.els.btnQueueClose.addEventListener("click", () => setQueueOpen(false));
  ui.els.btnQueueClear.addEventListener("click", clearQueue);
  ui.els.queueList.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-queue-remove]");
    if (remove) {
      removeFromQueue(remove.dataset.queueRemove);
      return;
    }
    const playButton = event.target.closest("[data-queue-play]");
    if (playButton) void playQueueItem(playButton.dataset.queuePlay);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!queueOpen) return;
    if (ui.els.queuePanel.contains(event.target) || ui.els.btnQueue.contains(event.target)) {
      return;
    }
    setQueueOpen(false);
  });

  // Lyrics side panel
  ui.els.btnLyrics.addEventListener("click", (event) => {
    event.stopPropagation();
    setLyricsOpen(!lyricsOpen);
  });
  ui.els.btnLyricsClose.addEventListener("click", () => closeLyrics());
  ui.els.lyricsBody.addEventListener("click", (event) => {
    const retry = event.target.closest("[data-lyrics-retry]");
    if (retry) {
      retryLyrics();
      return;
    }
    const line = event.target.closest(".lyrics-line");
    if (!line) return;
    const time = Number(line.dataset.lyricsTime);
    if (!Number.isFinite(time)) return;
    seekTo(time);
    syncLyricsToTime();
  });

  // Track context menu (right-click / ContextMenu key)
  ui.els.trackMenu.addEventListener("click", (event) => {
    const item = event.target.closest("[data-track-action]");
    if (!item) return;
    const ids = contextTrackIds.slice();
    const action = item.dataset.trackAction;
    closeTrackMenu();
    if (ids.length === 0) return;
    if (action === "reveal") void revealTrackById(ids[0]);
    else if (action === "edit-tags") openTagEditor(ids[0]);
    else if (action === "play-next") playNext(ids);
    else if (action === "queue-add") addToQueue(ids);
    else if (action === "favorite") {
      const allFavorite = ids.every((id) => state.favorites.has(id));
      toggleFavoriteMany(ids, !allFavorite);
    } else if (action === "delete") openDeleteConfirm(ids);
  });
  ui.els.trackMenu.addEventListener("keydown", (event) => {
    const count = ui.els.trackMenu.querySelectorAll('[role="menuitem"]:not([hidden])').length;
    const index = ui.focusedTrackMenuItemIndex();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      ui.focusTrackMenuItem(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      ui.focusTrackMenuItem(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      ui.focusTrackMenuItem(0);
    } else if (event.key === "End") {
      event.preventDefault();
      ui.focusTrackMenuItem(Math.max(count - 1, 0));
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeTrackMenu({ restoreFocus: true });
    } else if (event.key === "Tab") {
      closeTrackMenu();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (ui.els.trackMenu.hidden) return;
    if (ui.els.trackMenu.contains(event.target)) return;
    closeTrackMenu();
  });
  ui.els.list.addEventListener("scroll", () => closeTrackMenu(), { passive: true });
  window.addEventListener("resize", () => closeTrackMenu());
  window.addEventListener("blur", () => closeTrackMenu());

  // Confirmation dialog (track deletion, history clearing)
  ui.els.btnConfirmCancel.addEventListener("click", () => closeConfirmDialog({ restoreFocus: true }));
  ui.els.btnConfirmOk.addEventListener("click", () => confirmCurrentAction());
  ui.els.confirmDialog.addEventListener("pointerdown", (event) => {
    if (event.target === ui.els.confirmDialog) closeConfirmDialog({ restoreFocus: true });
  });
  ui.els.btnResetOrder.addEventListener("click", resetTrackOrder);

  // Tag editor dialog
  ui.els.btnTagCover.addEventListener("click", () => void pickTagCover());
  ui.els.btnTagCancel.addEventListener("click", () => closeTagDialog({ restoreFocus: true }));
  ui.els.btnTagSave.addEventListener("click", () => void saveTagDialog());
  ui.els.tagDialog.addEventListener("pointerdown", (event) => {
    if (event.target === ui.els.tagDialog) closeTagDialog({ restoreFocus: true });
  });
  ui.els.tagDialog.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    if (event.target instanceof HTMLInputElement) {
      event.preventDefault();
      void saveTagDialog();
    }
  });

  // Statistics dialog
  ui.els.btnStatsClose.addEventListener("click", closeStats);
  ui.els.btnClearHistory.addEventListener("click", () => {
    if (state.history.length === 0) {
      ui.showToast("История прослушиваний уже пуста", "info");
      return;
    }
    openClearHistoryConfirm();
  });
  ui.els.statsOverlay.addEventListener("pointerdown", (event) => {
    if (event.target === ui.els.statsOverlay) closeStats();
  });
  ui.els.statsTabs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-stats-tab]");
    if (!button) return;
    state.statsTab = button.dataset.statsTab === "history" ? "history" : "overview";
    renderStats();
  });
  ui.els.statsPeriods.addEventListener("click", (event) => {
    const button = event.target.closest("[data-stats-period]");
    if (!button) return;
    state.statsPeriod = button.dataset.statsPeriod;
    renderStats();
  });
  ui.els.statsBody.addEventListener("click", (event) => {
    const button = event.target.closest("[data-stats-play]");
    if (!button) return;
    const id = button.dataset.statsPlay;
    const index = state.trackIndex.get(id);
    if (index == null) return;
    closeStats();
    void loadTrack(index, { autoplay: true, startAt: 0 });
  });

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

  // Audio elements (both decks; handlers ignore events from the idle deck)
  for (const el of [ui.els.audio, ui.els.audioB]) {
    el.addEventListener("loadedmetadata", onLoadedMetadata);
    el.addEventListener("durationchange", onDurationChange);
    el.addEventListener("timeupdate", onTimeUpdate);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onAudioError);
  }

  // Global in-window shortcuts
  window.addEventListener("keydown", onGlobalKeydown);

  // Persist state when the page is hidden or about to unload
  const persistBeforeExit = () => {
    flushHistoryProgress();
    void finalizeHistorySession(false);
    void persistNow();
  };
  window.addEventListener("pagehide", persistBeforeExit);
  window.addEventListener("beforeunload", persistBeforeExit);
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
  ui.setQueueOpen(false);
  ui.setLyricsOpen(false);
  ui.setStatsOpen(false);
  ui.setDropOverlayVisible(false);
  ui.updateSleepUI({ mode: "off", label: "Таймер выключен", active: false });
  ui.updateCrossfadeUI(0);
  ui.renderQueue([]);
  ui.setLibraryActionsVisible({ current: false, exportable: false });
  ui.updateSelectionUI({ count: 0 });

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
      "tray-volume",
      (volume) => {
        const next = Number(volume);
        if (Number.isFinite(next)) setVolume(clamp(next, 0, 1));
      },
    ],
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
  // (Win+Up, snap layouts, titlebar double-click, etc.) and remember the
  // normal window bounds for the next launch.
  const mainWindow = api.currentWindow();
  if (mainWindow) {
    try {
      await mainWindow.onResized(() => {
        void syncMaximizeUI();
        void syncCompactWidth();
        scheduleSaveWindowBounds();
      });
      await mainWindow.onMoved(() => {
        scheduleSaveWindowBounds();
      });
    } catch (err) {
      console.warn("window listeners failed", err);
    }
    await syncMaximizeUI();
  }

  // Native file/folder drops onto the window.
  try {
    await api.onDragDropEvent((event) => {
      const payload = event?.payload || {};
      if (payload.type === "enter" || payload.type === "over") {
        if (!state.config.compact) ui.setDropOverlayVisible(true);
      } else if (payload.type === "leave") {
        ui.setDropOverlayVisible(false);
      } else if (payload.type === "drop") {
        ui.setDropOverlayVisible(false);
        const paths = Array.isArray(payload.paths) ? payload.paths : [];
        const target = paths.find((path) => typeof path === "string" && path.length > 0);
        if (target) void openTargetFromPath(target);
      }
    });
  } catch (err) {
    console.warn("onDragDropEvent listener failed", err);
  }

  // Application version in the settings popover.
  api
    .getAppVersion()
    .then((version) => ui.updateSettingsVersion(version))
    .catch((err) => console.warn("get_app_version failed", err));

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
  state.config.normalizeVolume = Boolean(state.config.normalizeVolume);
  state.config.crossfadeSec = clamp(Math.round(Number(state.config.crossfadeSec) || 0), 0, 12);
  state.config.sortField = SORT_FIELDS.includes(state.config.sortField)
    ? state.config.sortField
    : null;
  state.config.sortDir = state.config.sortDir === "desc" ? "desc" : "asc";
  const savedX = state.config.windowX;
  const savedY = state.config.windowY;
  state.config.windowX =
    typeof savedX === "number" && Number.isFinite(savedX) ? Math.round(savedX) : null;
  state.config.windowY =
    typeof savedY === "number" && Number.isFinite(savedY) ? Math.round(savedY) : null;
  const savedWidth = Number(state.config.windowWidth);
  const savedHeight = Number(state.config.windowHeight);
  state.config.windowWidth = Number.isFinite(savedWidth) && savedWidth > 0
    ? clamp(Math.round(savedWidth), WINDOW_MIN_WIDTH, WINDOW_MAX_SIZE)
    : 1180;
  state.config.windowHeight = Number.isFinite(savedHeight) && savedHeight > 0
    ? clamp(Math.round(savedHeight), WINDOW_MIN_HEIGHT, WINDOW_MAX_SIZE)
    : 760;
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
  ui.updateNormalizeUI(state.config.normalizeVolume);
  ui.updateCrossfadeUI(state.config.crossfadeSec);
  ui.updateExplorerUI(false);
  ui.updateAutostartUI(false);
  void syncAutostartFromOS();
  engine.setNormalization(1);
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
  configLoaded = true;
  syncTrayState();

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
