// DOM references and pure view-update helpers.
//
// ui.js never touches application state or audio: main.js computes values and
// calls these functions to reflect them in the interface.

import { icon } from "./icons.js";
import { setSlider } from "./slider.js";
import { basename, clamp, escapeHtml, formatTime, formatTotalDuration, tracksLabel } from "./utils.js";

const $ = (id) => document.getElementById(id);

export const els = {
  titlebar: $("titlebar"),
  btnCompact: $("btnCompact"),
  btnPin: $("btnPin"),
  btnSettings: $("btnSettings"),
  btnStats: $("btnStats"),
  btnMinimize: $("btnMinimize"),
  btnMaximize: $("btnMaximize"),
  btnClose: $("btnClose"),

  settingsPanel: $("settingsPanel"),
  btnSettingsClose: $("btnSettingsClose"),
  settingsVersion: $("settingsVersion"),
  switchAutostart: $("switchAutostart"),
  switchAutoRefresh: $("switchAutoRefresh"),
  switchNormalize: $("switchNormalize"),
  switchExplorer: $("switchExplorer"),
  btnCheckUpdates: $("btnCheckUpdates"),
  btnOpenDataFolder: $("btnOpenDataFolder"),
  updateStatus: $("updateStatus"),
  sleepOptions: $("sleepOptions"),
  sleepStatus: $("sleepStatus"),
  crossfadeSlider: $("crossfadeSlider"),
  crossfadeValue: $("crossfadeValue"),

  topbar: $("topbar"),
  btnFolder: $("btnFolder"),
  btnRefresh: $("btnRefresh"),
  btnFolderLabel: $("btnFolderLabel"),
  search: document.querySelector(".search"),
  searchInput: $("searchInput"),
  btnClearSearch: $("btnClearSearch"),
  accents: $("accents"),

  filterTabs: $("filterTabs"),
  countAll: $("countAll"),
  countFav: $("countFav"),
  libraryInfo: $("libraryInfo"),

  content: $("content"),
  list: $("list"),
  trackList: $("trackList"),
  listHead: document.querySelector(".list__head"),
  btnResetOrder: $("btnResetOrder"),
  btnExportM3u: $("btnExportM3u"),
  btnRevealCurrent: $("btnRevealCurrent"),
  emptyState: $("emptyState"),

  selectionBar: $("selectionBar"),
  selectionCount: $("selectionCount"),
  btnSelectionFav: $("btnSelectionFav"),
  selectionFavLabel: $("selectionFavLabel"),
  btnSelectionQueue: $("btnSelectionQueue"),
  btnSelectionDelete: $("btnSelectionDelete"),
  btnSelectionClear: $("btnSelectionClear"),

  btnQueue: $("btnQueue"),
  queueBadge: $("queueBadge"),
  queuePanel: $("queuePanel"),
  queueSubtitle: $("queueSubtitle"),
  queueList: $("queueList"),
  btnQueueClear: $("btnQueueClear"),
  btnQueueClose: $("btnQueueClose"),

  btnLyrics: $("btnLyrics"),
  lyricsPanel: $("lyricsPanel"),
  lyricsBody: $("lyricsBody"),
  lyricsSubtitle: $("lyricsSubtitle"),
  btnLyricsClose: $("btnLyricsClose"),

  statsOverlay: $("statsOverlay"),
  statsPanel: $("statsPanel"),
  btnStatsClose: $("btnStatsClose"),
  btnClearHistory: $("btnClearHistory"),
  statsTabs: $("statsTabs"),
  statsPeriods: $("statsPeriods"),
  statsBody: $("statsBody"),
  statsSubtitle: $("statsSubtitle"),

  dropOverlay: $("dropOverlay"),

  eqPanel: $("eqPanel"),
  eqPresets: $("eqPresets"),
  eqBands: $("eqBands"),
  eqPresetLabel: $("eqPresetLabel"),
  btnEqReset: $("btnEqReset"),

  player: $("player"),
  playerCover: $("playerCover"),
  playerTitle: $("playerTitle"),
  playerArtist: $("playerArtist"),
  btnShuffle: $("btnShuffle"),
  btnPrev: $("btnPrev"),
  btnPlay: $("btnPlay"),
  btnNext: $("btnNext"),
  btnRepeat: $("btnRepeat"),
  timeCurrent: $("timeCurrent"),
  timeTotal: $("timeTotal"),
  progressSlider: $("progressSlider"),

  visualizer: $("visualizer"),
  btnEq: $("btnEq"),
  volume: document.querySelector(".volume"),
  btnMute: $("btnMute"),
  volumeSlider: $("volumeSlider"),
  compactVolume: $("compactVolume"),
  btnCompactMute: $("btnCompactMute"),
  compactVolumeSlider: $("compactVolumeSlider"),

  toastStack: $("toastStack"),
  audio: $("audio"),
  audioB: $("audioB"),

  trackMenu: $("trackMenu"),
  trackMenuFavLabel: $("trackMenuFavLabel"),
  trackMenuDeleteLabel: $("trackMenuDeleteLabel"),
  confirmDialog: $("confirmDialog"),
  confirmTitle: $("confirmTitle"),
  confirmText: $("confirmText"),
  confirmPath: $("confirmPath"),
  btnConfirmCancel: $("btnConfirmCancel"),
  btnConfirmOk: $("btnConfirmOk"),

  tagDialog: $("tagDialog"),
  tagDialogFile: $("tagDialogFile"),
  tagCoverPreview: $("tagCoverPreview"),
  tagCoverHint: $("tagCoverHint"),
  tagTitle: $("tagTitle"),
  tagArtist: $("tagArtist"),
  tagAlbum: $("tagAlbum"),
  tagFormNote: $("tagFormNote"),
  btnTagCover: $("btnTagCover"),
  btnTagCancel: $("btnTagCancel"),
  btnTagSave: $("btnTagSave"),
};

/* --------------------------------------------------------------------------
   Library toolbar / chrome
   -------------------------------------------------------------------------- */

export function setSearchClearVisible(hasQuery) {
  els.btnClearSearch.hidden = !hasQuery;
  els.search?.classList.toggle("has-query", hasQuery);
}

export function setFilterUI(filter) {
  els.filterTabs.querySelectorAll("[data-filter]").forEach((button) => {
    const active = button.dataset.filter === filter;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
  });
}

export function updateCounts(total, favorites) {
  els.countAll.textContent = String(total);
  els.countFav.textContent = String(favorites);
}

export function updateLibraryInfo({ folder, count, totalDuration }) {
  if (!folder) {
    els.libraryInfo.textContent = "Папка с музыкой не выбрана";
    els.libraryInfo.title = "";
    return;
  }
  const parts = [basename(folder), tracksLabel(count)];
  if (count > 0) parts.push(formatTotalDuration(totalDuration));
  els.libraryInfo.textContent = parts.join(" · ");
  els.libraryInfo.title = folder;
}

/** Reflect scanning state on the folder / refresh buttons. */
export function setLoading(loading, folder) {
  els.btnFolder.disabled = loading;
  els.btnRefresh.disabled = loading;
  els.btnRefresh.hidden = !folder;
  els.btnRefresh.classList.toggle("is-spinning", loading);
  els.btnFolderLabel.textContent = loading ? "Сканирование…" : folder ? basename(folder) : "Выбрать папку";
  els.btnFolder.title = folder
    ? `Текущая папка: ${folder}\nНажмите, чтобы выбрать другую`
    : "Выбрать папку с музыкой";
}

/* --------------------------------------------------------------------------
   Track list / empty state
   -------------------------------------------------------------------------- */

function rowTemplate(
  track,
  index,
  position,
  { isCurrent, isPlaying, isFavorite, isSelected, reorderable },
) {
  const title = escapeHtml(track.title || "Без названия");
  const artist = escapeHtml(track.artist || "Неизвестный исполнитель");
  const album = escapeHtml(track.album || "—");
  const cover = track.cover
    ? `<img src="${track.cover}" alt="" loading="lazy" decoding="async" draggable="false" />`
    : `<span class="cover-fallback">${icon("note")}</span>`;

  const classes = ["track"];
  if (isCurrent) {
    classes.push("is-playing");
    if (!isPlaying) classes.push("is-paused");
  }
  if (isSelected) classes.push("is-selected");

  return `<div class="${classes.join(" ")}" data-index="${index}" data-id="${escapeHtml(track.id)}" role="listitem" tabindex="0" aria-selected="${isSelected ? "true" : "false"}" aria-label="${title} — ${artist}">
    <span class="track__grip" aria-hidden="true" title="Перетащите, чтобы изменить порядок">${icon("grip")}</span>
    <div class="track__index" aria-hidden="true">
      <span class="track__num">${position}</span>
      <span class="track__play-hint">${icon("play")}</span>
      <span class="track__eq"><i></i><i></i><i></i></span>
    </div>
    <div class="track__main">
      <div class="track__cover">${cover}</div>
      <div class="track__text">
        <div class="track__title" title="${title}">${title}</div>
        <div class="track__artist" title="${artist}">${artist}</div>
      </div>
    </div>
    <div class="track__album" title="${album}">${album}</div>
    <div class="track__duration">${formatTime(track.duration)}</div>
    <button class="track__fav${isFavorite ? " is-active" : ""}" type="button" data-action="favorite" title="${isFavorite ? "Убрать из избранного" : "В избранное"}" aria-label="${isFavorite ? "Убрать из избранного" : "Добавить в избранное"}" aria-pressed="${isFavorite}">
      ${icon(isFavorite ? "heart" : "heartOutline")}
    </button>
  </div>`;
}

function emptyTemplate(info) {
  const formats = `<div class="empty__formats">${["MP3", "FLAC", "OGG", "WAV", "M4A"]
    .map((format) => `<span class="empty__format">${format}</span>`)
    .join("")}</div>`;

  const card = ({ art, spinning = false, title, text, action = null, actionLabel = "", actionIcon = "folder", showFormats = false }) => `
    <div class="empty__card">
      <div class="empty__art${spinning ? " empty__art--spinning" : ""}">${icon(art)}</div>
      <h2 class="empty__title">${title}</h2>
      <p class="empty__text">${text}</p>
      ${
        action
          ? `<button class="btn btn--accent empty__btn" type="button" data-empty-action="${action}">${icon(actionIcon)}<span>${actionLabel}</span></button>`
          : ""
      }
      ${showFormats ? formats : ""}
    </div>`;

  if (info.loading) {
    return card({
      art: "refresh",
      spinning: true,
      title: "Сканируем папку…",
      text: "Читаем теги и обложки аудиофайлов. Для больших библиотек это может занять несколько секунд.",
    });
  }

  if (!info.hasFolder) {
    return card({
      art: "note",
      title: "Ваша музыка — здесь",
      text: "Выберите папку с аудиофайлами на компьютере. MiscPlayer просканирует вложенные папки, прочитает теги и обложки и соберёт библиотеку.",
      action: "select",
      actionLabel: "Выбрать папку с музыкой",
      actionIcon: "folder",
      showFormats: true,
    });
  }

  if (info.totalTracks === 0) {
    const skippedNote =
      info.skipped > 0
        ? `Найдено поддерживаемых файлов: ${info.skipped}, но их не удалось прочитать. Попробуйте выбрать другую папку.`
        : "В выбранной папке и её подпапках не найдено аудиофайлов. Поддерживаемые форматы:";
    return card({
      art: "folder",
      title: "В папке нет музыки",
      text: skippedNote,
      action: "select",
      actionLabel: "Выбрать другую папку",
      actionIcon: "folder",
      showFormats: info.skipped === 0,
    });
  }

  if (info.query) {
    const scope = info.filter === "favorites" ? "в избранном " : "";
    return card({
      art: "search",
      title: "Ничего не найдено",
      text: `По запросу «${escapeHtml(info.query)}» ${scope}ничего нет. Попробуйте изменить запрос или очистите поиск.`,
      action: "clear-search",
      actionLabel: "Очистить поиск",
      actionIcon: "close",
    });
  }

  // Library has tracks, there is no search query, yet nothing is visible:
  // the user is on the "Favorites" tab with an empty favourites list.
  return card({
    art: "heart",
    title: "В избранном пока пусто",
    text: "Нажмите на сердечко рядом с треком, чтобы добавить его в избранное. Избранные треки сохраняются между запусками.",
    action: "show-all",
    actionLabel: "Показать все треки",
    actionIcon: "heart",
  });
}

/**
 * Render the visible rows (or the empty state).
 * `empty` describes the library for empty-state selection.
 */
export function renderTrackList({
  visible,
  currentId,
  isPlaying,
  favorites,
  selectedIds = new Set(),
  reorderable = false,
  empty,
}) {
  els.trackList.classList.toggle("is-reorderable", Boolean(reorderable));
  if (visible.length === 0) {
    els.list.hidden = true;
    els.trackList.innerHTML = "";
    els.emptyState.innerHTML = emptyTemplate(empty);
    els.emptyState.hidden = false;
    return;
  }

  els.emptyState.hidden = true;
  els.emptyState.innerHTML = "";
  els.list.hidden = false;

  const html = visible
    .map(({ track, index }, position) =>
      rowTemplate(track, index, position + 1, {
        isCurrent: track.id === currentId,
        isPlaying,
        isFavorite: favorites.has(track.id),
        isSelected: selectedIds.has(track.id),
        reorderable,
      }),
    )
    .join("");
  els.trackList.innerHTML = html;
}

/** Show or hide the "Сбросить порядок" button in the library toolbar. */
export function setResetOrderVisible(visible) {
  els.btnResetOrder.hidden = !visible;
}

/** Show or hide the "К текущему треку" and M3U export buttons. */
export function setLibraryActionsVisible({ current = false, exportable = false } = {}) {
  els.btnRevealCurrent.hidden = !current;
  els.btnExportM3u.hidden = !exportable;
}

/** Reflect the active sort column/direction on the list header buttons. */
export function updateSortUI(field, dir) {
  els.listHead.querySelectorAll("[data-sort]").forEach((button) => {
    const active = Boolean(field) && button.dataset.sort === field;
    button.classList.toggle("is-active", active);
    button.classList.toggle("is-desc", active && dir === "desc");
    if (active) {
      button.setAttribute(
        "aria-sort",
        dir === "desc" ? "descending" : "ascending",
      );
    } else {
      button.removeAttribute("aria-sort");
    }
  });
}

/** Reflect the multi-selection state in the selection bar. */
export function updateSelectionUI({ count = 0, allFavorite = false } = {}) {
  els.selectionBar.hidden = count <= 0;
  if (count <= 0) return;
  els.selectionCount.textContent = `Выбрано: ${count}`;
  els.selectionFavLabel.textContent = allFavorite ? "Убрать из избранного" : "В избранное";
  const slot = els.btnSelectionFav.querySelector("[data-icon]");
  if (slot) slot.innerHTML = icon(allFavorite ? "heart" : "heartOutline");
  els.btnSelectionDelete.title = `Удалить выбранные треки (${count})`;
}

/** Toggle the "playing" indicators on existing rows without re-rendering. */
export function syncPlayingState(currentId, isPlaying) {
  for (const row of els.trackList.children) {
    const isCurrent = row.dataset.id === currentId;
    row.classList.toggle("is-playing", isCurrent);
    row.classList.toggle("is-paused", isCurrent && !isPlaying);
  }
}

/** Scroll the playing row into view (if it is present in the filtered list). */
export function revealCurrent(currentId) {
  if (!currentId) return;
  for (const row of els.trackList.children) {
    if (row.dataset.id === currentId) {
      row.scrollIntoView({ block: "nearest" });
      return;
    }
  }
}

/* --------------------------------------------------------------------------
   Now playing / transport
   -------------------------------------------------------------------------- */

export function updateNowPlaying(track) {
  if (!track) {
    els.playerTitle.textContent = "Ничего не играет";
    els.playerTitle.title = "";
    els.playerArtist.textContent = "Выберите трек из библиотеки";
    els.playerArtist.title = "";
    els.playerCover.innerHTML = `<span class="cover-fallback">${icon("note")}</span>`;
    document.title = "MiscPlayer";
    return;
  }

  const artist = track.artist || "Неизвестный исполнитель";
  els.playerTitle.textContent = track.title || "Без названия";
  els.playerTitle.title = els.playerTitle.textContent;
  els.playerArtist.textContent = artist;
  els.playerArtist.title = artist;
  els.playerCover.innerHTML = track.cover
    ? `<img src="${track.cover}" alt="" draggable="false" />`
    : `<span class="cover-fallback">${icon("note")}</span>`;
  document.title = `${track.title || "Без названия"} — ${artist}`;
}

export function updatePlayButtons(isPlaying) {
  els.btnPlay.innerHTML = icon(isPlaying ? "pause" : "play");
  els.btnPlay.title = isPlaying ? "Пауза (Space)" : "Воспроизвести (Space)";
  els.btnPlay.setAttribute("aria-label", isPlaying ? "Пауза" : "Воспроизвести");
}

export function updateProgress(current, duration) {
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const rawCurrent = Number.isFinite(current) ? current : 0;
  const cur = dur > 0 ? Math.min(Math.max(0, rawCurrent), dur) : 0;
  const fraction = dur > 0 ? cur / dur : 0;
  els.timeCurrent.textContent = formatTime(cur);
  els.timeTotal.textContent = formatTime(dur);
  setSlider(els.progressSlider, fraction, `${formatTime(cur)} из ${formatTime(dur)}`);
}

function updateMuteButton(button, muted) {
  const slot = button.querySelector("[data-icon]");
  if (slot) {
    slot.dataset.icon = muted ? "volumeMute" : "volume";
    slot.innerHTML = icon(muted ? "volumeMute" : "volume");
  }
  button.title = muted ? "Включить звук (M)" : "Выключить звук (M)";
  button.setAttribute("aria-label", muted ? "Включить звук" : "Выключить звук");
  button.setAttribute("aria-pressed", String(Boolean(muted)));
}

export function updateVolumeUI(volume, muted) {
  const shown = muted ? 0 : volume;
  const text = `${Math.round(shown * 100)}%`;
  setSlider(els.volumeSlider, shown, text);
  setSlider(els.compactVolumeSlider, shown, text);

  const silent = muted || volume === 0;
  els.volume.classList.toggle("is-muted", silent);
  els.compactVolume.classList.toggle("is-muted", silent);
  updateMuteButton(els.btnMute, muted);
  updateMuteButton(els.btnCompactMute, muted);
}

export function updateShuffleUI(enabled) {
  els.btnShuffle.classList.toggle("is-active", enabled);
  els.btnShuffle.setAttribute("aria-pressed", String(enabled));
  els.btnShuffle.title = enabled ? "Перемешивание: включено" : "Перемешивание: выключено";
}

export function updateRepeatUI(mode) {
  const labels = {
    off: "Повтор: выключен",
    all: "Повтор: весь список",
    one: "Повтор: один трек",
  };
  els.btnRepeat.classList.toggle("is-active", mode !== "off");
  els.btnRepeat.classList.toggle("is-one", mode === "one");
  els.btnRepeat.setAttribute("aria-pressed", String(mode !== "off"));
  els.btnRepeat.title = labels[mode] || labels.off;
  els.btnRepeat.setAttribute("aria-label", labels[mode] || labels.off);
}

/* --------------------------------------------------------------------------
   Window chrome / settings
   -------------------------------------------------------------------------- */

/** Replace the icon of a titlebar pill without wiping its text label. */
function setPillIcon(button, name) {
  const slot = button.querySelector(".titlebar__pill-icon");
  if (slot) slot.innerHTML = icon(name);
}

export function updatePinUI(enabled) {
  els.btnPin.classList.toggle("is-active", enabled);
  els.btnPin.setAttribute("aria-pressed", String(enabled));
  els.btnPin.title = enabled ? "Поверх всех окон: включено" : "Поверх всех окон";
  els.btnPin.setAttribute("aria-label", els.btnPin.title);
}

/** Show or hide the settings popover and reflect it on the titlebar pill. */
export function setSettingsOpen(open) {
  els.settingsPanel.hidden = !open;
  els.btnSettings.classList.toggle("is-active", open);
  els.btnSettings.setAttribute("aria-expanded", String(open));
}

export function updateAutostartUI(enabled) {
  els.switchAutostart.checked = Boolean(enabled);
}

export function updateAutoRefreshUI(enabled) {
  els.switchAutoRefresh.checked = Boolean(enabled);
}

export function updateNormalizeUI(enabled) {
  els.switchNormalize.checked = Boolean(enabled);
}

export function updateExplorerUI(enabled) {
  els.switchExplorer.checked = Boolean(enabled);
}

export function updateSettingsVersion(version) {
  if (version) els.settingsVersion.textContent = String(version);
}

/** Status line under the update/data buttons ("Проверяем…", result, error). */
export function setUpdateStatus(text, type = "info") {
  els.updateStatus.hidden = !text;
  els.updateStatus.textContent = text || "";
  els.updateStatus.classList.toggle("is-error", type === "error");
  els.updateStatus.classList.toggle("is-success", type === "success");
}

export function setUpdateBusy(busy) {
  els.btnCheckUpdates.disabled = Boolean(busy);
  els.btnCheckUpdates.classList.toggle("is-spinning", Boolean(busy));
}

/* --------------------------------------------------------------------------
   Queue panel
   -------------------------------------------------------------------------- */

function queueRowTemplate(track) {
  const title = escapeHtml(track.title || "Без названия");
  const artist = escapeHtml(track.artist || "Неизвестный исполнитель");
  const cover = track.cover
    ? `<img src="${track.cover}" alt="" loading="lazy" decoding="async" draggable="false" />`
    : `<span class="cover-fallback">${icon("note")}</span>`;
  return `<div class="queue-row" data-queue-id="${escapeHtml(track.id)}">
    <button class="queue-row__main" type="button" data-queue-play="${escapeHtml(track.id)}" title="Воспроизвести сейчас">
      <span class="queue-row__cover">${cover}</span>
      <span class="queue-row__text">
        <span class="queue-row__title">${title}</span>
        <span class="queue-row__artist">${artist}</span>
      </span>
    </button>
    <button class="queue-row__remove" type="button" data-queue-remove="${escapeHtml(track.id)}" title="Убрать из очереди" aria-label="Убрать «${title}» из очереди">
      ${icon("close")}
    </button>
  </div>`;
}

/** Render the play queue popover and its badge on the player button. */
export function renderQueue(tracks) {
  const count = tracks.length;
  els.queueBadge.hidden = count === 0;
  els.queueBadge.textContent = count > 99 ? "99+" : String(count);
  els.btnQueue.title = count > 0 ? `Очередь воспроизведения (${count})` : "Очередь воспроизведения";
  els.btnQueueClear.disabled = count === 0;
  els.queueSubtitle.textContent =
    count > 0
      ? `${count} ${count === 1 ? "трек" : count >= 2 && count <= 4 ? "трека" : "треков"} · следующими`
      : "Очередь пуста";
  if (count === 0) {
    els.queueList.innerHTML = `<div class="queue-empty">
      <span class="queue-empty__icon">${icon("queue")}</span>
      <div class="queue-empty__title">Очередь пуста</div>
      <div class="queue-empty__text">Нажмите правой кнопкой по треку и выберите «Играть следующим» или «Добавить в очередь».</div>
    </div>`;
    return;
  }
  els.queueList.innerHTML = tracks.map(queueRowTemplate).join("");
}

export function setQueueOpen(open) {
  els.queuePanel.hidden = !open;
  els.btnQueue.classList.toggle("is-active", Boolean(open));
  els.btnQueue.setAttribute("aria-pressed", String(Boolean(open)));
}

/* --------------------------------------------------------------------------
   Lyrics panel
   -------------------------------------------------------------------------- */

export function setLyricsOpen(open) {
  els.lyricsPanel.hidden = !open;
  els.btnLyrics.classList.toggle("is-active", Boolean(open));
  els.btnLyrics.setAttribute("aria-pressed", String(Boolean(open)));
}

export function updateLyricsSubtitle(text) {
  els.lyricsSubtitle.textContent = text || "";
}

let activeLyricIndex = -1;
let activeLyricDots = "none";

export function resetLyricsActive() {
  activeLyricIndex = -1;
  activeLyricDots = "none";
}

export function renderLyricsLoading(title, text) {
  activeLyricIndex = -1;
  els.lyricsBody.scrollTop = 0;
  els.lyricsBody.innerHTML = `<div class="lyrics-state">
    <span class="lyrics-state__icon is-spinning">${icon("refresh")}</span>
    <div class="lyrics-state__title">${escapeHtml(title)}</div>
    <div class="lyrics-state__text">${escapeHtml(text)}</div>
  </div>`;
}

export function renderLyricsState({ title, text, retryLabel = "" }) {
  activeLyricIndex = -1;
  els.lyricsBody.scrollTop = 0;
  const retry = retryLabel
    ? `<button class="btn btn--ghost btn--sm" type="button" data-lyrics-retry>${icon("refresh")}<span>${escapeHtml(retryLabel)}</span></button>`
    : "";
  els.lyricsBody.innerHTML = `<div class="lyrics-state">
    <span class="lyrics-state__icon">${icon("lyrics")}</span>
    <div class="lyrics-state__title">${escapeHtml(title)}</div>
    <div class="lyrics-state__text">${escapeHtml(text)}</div>
    ${retry}
  </div>`;
}

/**
 * Render synced lyrics. `lines` items carry `time`, `text`, `breakAfter` (start
 * a new verse block) and `pauseDots` (long gap after the line); `introDots`
 * reserves the indicator slot before the first line for a long intro. Pause
 * dots are always in the layout (so appearing/disappearing never shifts the
 * scroll position) and are only toggled visible by `setLyricsActiveLine`.
 */
export function renderLyricsSynced(lines, { introDots = false } = {}) {
  activeLyricIndex = -1;
  activeLyricDots = "none";
  els.lyricsBody.scrollTop = 0;
  const dotsMarkup = (attrs) =>
    `<div class="lyrics-dots" ${attrs} aria-hidden="true"><span></span><span></span><span></span></div>`;
  const parts = [];
  if (introDots && lines.length > 0) parts.push(dotsMarkup('data-lyrics-dots="intro"'));
  lines.forEach((line, index) => {
    const classes = ["lyrics-line"];
    if (line.breakAfter) classes.push("is-break");
    parts.push(
      `<button class="${classes.join(" ")}" type="button" data-lyrics-index="${index}" data-lyrics-time="${line.time.toFixed(3)}">${escapeHtml(line.text)}</button>`,
    );
    if (line.pauseDots && index < lines.length - 1) {
      parts.push(dotsMarkup(`data-lyrics-dots-after="${index}"`));
    }
  });
  els.lyricsBody.innerHTML = `<div class="lyrics-lines">${parts.join("")}</div>`;
}

export function renderLyricsPlain(text) {
  activeLyricIndex = -1;
  activeLyricDots = "none";
  els.lyricsBody.scrollTop = 0;
  els.lyricsBody.innerHTML = `<div class="lyrics-plain">${escapeHtml(text)}</div>`;
}

/**
 * Highlight the current synced line, show the instrumental pause dots (`dots`
 * is "none", "intro" or the index of the line followed by a long pause) and
 * smoothly centre the line in the panel when the active line changes.
 */
export function setLyricsActiveLine(index, { scroll = true, dots = "none" } = {}) {
  const lineChanged = index !== activeLyricIndex;
  if (!lineChanged && dots === activeLyricDots) return;
  activeLyricIndex = index;
  activeLyricDots = dots;
  const lines = els.lyricsBody.querySelectorAll(".lyrics-line");
  lines.forEach((line, i) => {
    line.classList.toggle("is-active", i === index);
    line.classList.toggle("is-past", index >= 0 && i < index);
  });
  els.lyricsBody.querySelectorAll(".lyrics-dots").forEach((el) => {
    const isIntro = el.dataset.lyricsDots === "intro";
    const after = el.dataset.lyricsDotsAfter != null ? Number(el.dataset.lyricsDotsAfter) : null;
    const visible = dots === "intro" ? isIntro : !isIntro && after === dots;
    el.classList.toggle("is-visible", visible);
  });
  if (scroll && lineChanged && index >= 0 && lines[index]) {
    lines[index].scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

/* --------------------------------------------------------------------------
   Statistics dialog
   -------------------------------------------------------------------------- */

export function setStatsOpen(open) {
  els.statsOverlay.hidden = !open;
  els.btnStats.classList.toggle("is-active", Boolean(open));
  els.btnStats.setAttribute("aria-expanded", String(Boolean(open)));
}

export function updateStatsControls({ tab, period }) {
  els.statsTabs.querySelectorAll("[data-stats-tab]").forEach((button) => {
    const active = button.dataset.statsTab === tab;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
  });
  els.statsPeriods.querySelectorAll("[data-stats-period]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.statsPeriod === period);
  });
}

export function renderStatsBody(html) {
  els.statsBody.innerHTML = html;
  els.statsBody.scrollTop = 0;
}

export function setDropOverlayVisible(visible) {
  els.dropOverlay.hidden = !visible;
}

/**
 * Reflect sleep-timer state in the settings panel and on the Settings pill.
 * `mode` is "off" | "15" | "30" | "60" | "end".
 */
export function updateSleepUI({ mode, label, active }) {
  els.sleepOptions.querySelectorAll("[data-sleep]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.sleep === mode);
  });
  els.sleepStatus.textContent = label;
  els.btnSettings.classList.toggle("has-timer", Boolean(active));
  els.btnSettings.title = active ? `Настройки · Таймер сна: ${label}` : "Настройки";
}

/** Reflect the crossfade duration (0..12 seconds, 0 = off) in Settings. */
export function updateCrossfadeUI(seconds) {
  const value = clamp(Math.round(Number(seconds) || 0), 0, 12);
  const label = value === 0 ? "Выкл" : `${value} с`;
  setSlider(els.crossfadeSlider, value / 12, label);
  els.crossfadeSlider.setAttribute("aria-valuenow", String(value));
  els.crossfadeSlider.setAttribute("aria-valuetext", label);
  els.crossfadeValue.textContent = label;
}

export function updateFullscreenUI(fullscreen) {
  document.body.classList.toggle("is-fullscreen", fullscreen);
}

export function updateCompactUI(compact) {
  document.body.classList.toggle("is-compact", compact);
  els.btnCompact.classList.toggle("is-active", compact);
  setPillIcon(els.btnCompact, compact ? "expand" : "compact");
  const label = els.btnCompact.querySelector(".titlebar__pill-label");
  if (label) label.textContent = compact ? "Развернуть" : "Мини";
  els.btnCompact.title = compact
    ? "Вернуть обычный вид"
    : "Мини-плеер (компактное окно, ширина меняется за боковые края)";
  els.btnCompact.setAttribute("aria-label", compact ? "Вернуть обычный вид" : "Мини-плеер");
  els.btnCompact.setAttribute("aria-pressed", String(compact));
}

export function updateMaximizeUI(maximized) {
  document.body.classList.toggle("is-maximized", maximized);
  els.btnMaximize.innerHTML = icon(maximized ? "restore" : "maximize");
  els.btnMaximize.title = maximized ? "Восстановить" : "Развернуть";
  els.btnMaximize.setAttribute("aria-label", maximized ? "Восстановить" : "Развернуть");
  els.btnMaximize.setAttribute("aria-pressed", String(maximized));
}

export function updateAccentUI(accent) {
  document.documentElement.dataset.accent = accent;
  els.accents.querySelectorAll("[data-accent]").forEach((button) => {
    const active = button.dataset.accent === accent;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

export function setEqButtonActive(active) {
  els.btnEq.classList.toggle("is-active", active);
  els.btnEq.setAttribute("aria-pressed", String(active));
}

/* --------------------------------------------------------------------------
   Track context menu + confirmation dialog
   -------------------------------------------------------------------------- */

/** Show the track context menu at viewport coordinates, clamped to the window. */
export function showTrackMenu(x, y) {
  const menu = els.trackMenu;
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const margin = 8;
  const left = clamp(Number(x) || 0, margin, Math.max(margin, window.innerWidth - rect.width - margin));
  const top = clamp(Number(y) || 0, margin, Math.max(margin, window.innerHeight - rect.height - margin));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

export function hideTrackMenu() {
  els.trackMenu.hidden = true;
}

/** Focus a context-menu item by index (wraps around, skips hidden items). */
function visibleTrackMenuItems() {
  return [...els.trackMenu.querySelectorAll('[role="menuitem"]')].filter(
    (item) => !item.hidden,
  );
}

export function focusTrackMenuItem(index = 0) {
  const items = visibleTrackMenuItems();
  if (items.length === 0) return;
  items[((index % items.length) + items.length) % items.length].focus();
}

/** Return the index of the currently focused context-menu item, or -1. */
export function focusedTrackMenuItemIndex() {
  return visibleTrackMenuItems().indexOf(document.activeElement);
}

/**
 * Adapt the track context menu to the current selection:
 * `canReveal` hides "Показать в проводнике" for multi-track actions,
 * `allFavorite` swaps the favourite label/icon and `deleteCount` sets the
 * delete label.
 */
export function prepareTrackMenu({ canReveal = true, canEdit = true, allFavorite = false, deleteCount = 1 } = {}) {
  const reveal = els.trackMenu.querySelector('[data-track-action="reveal"]');
  if (reveal) reveal.hidden = !canReveal;
  const edit = els.trackMenu.querySelector('[data-track-action="edit-tags"]');
  if (edit) edit.hidden = !canEdit;
  els.trackMenuFavLabel.textContent = allFavorite ? "Убрать из избранного" : "В избранное";
  const favIcon = els.trackMenu.querySelector('[data-track-action="favorite"] [data-icon]');
  if (favIcon) favIcon.innerHTML = icon(allFavorite ? "heart" : "heartOutline");
  els.trackMenuDeleteLabel.textContent =
    deleteCount > 1 ? `Удалить выбранные (${deleteCount})` : "Удалить трек";
}

let confirmLabelText = "Удалить";
let confirmBusyText = "Удаление…";

export function openConfirmDialog({
  title,
  text,
  path = "",
  confirmLabel = "Удалить",
  busyLabel = "Удаление…",
}) {
  confirmLabelText = confirmLabel;
  confirmBusyText = busyLabel;
  els.confirmTitle.textContent = title;
  els.confirmText.textContent = text;
  els.confirmPath.textContent = path;
  els.confirmPath.hidden = !path;
  setConfirmBusy(false);
  els.confirmDialog.hidden = false;
  els.btnConfirmCancel.focus();
}

export function closeConfirmDialog() {
  els.confirmDialog.hidden = true;
  setConfirmBusy(false);
}

export function setConfirmBusy(busy) {
  els.btnConfirmCancel.disabled = busy;
  els.btnConfirmOk.disabled = busy;
  els.btnConfirmOk.textContent = busy ? confirmBusyText : confirmLabelText;
}

/* --------------------------------------------------------------------------
   Tag editor dialog
   -------------------------------------------------------------------------- */

const TAG_COVER_FALLBACK = `<span class="cover-fallback">${icon("note")}</span>`;

export function openTagDialog({ fileName = "", title = "", artist = "", album = "", cover = null }) {
  els.tagDialogFile.textContent = fileName || "";
  els.tagTitle.value = title || "";
  els.tagArtist.value = artist || "";
  els.tagAlbum.value = album || "";
  setTagCoverPreview(cover, "Текущая обложка");
  setTagNote("");
  setTagBusy(false);
  els.tagDialog.hidden = false;
  els.tagTitle.focus();
  els.tagTitle.select();
}

export function closeTagDialog() {
  els.tagDialog.hidden = true;
  setTagBusy(false);
  setTagNote("");
}

/** Show an image (data URI / asset URL) in the cover preview, or the fallback icon. */
export function setTagCoverPreview(src, hint = "") {
  els.tagCoverPreview.innerHTML = src
    ? `<img src="${escapeHtml(src)}" alt="" draggable="false" />`
    : TAG_COVER_FALLBACK;
  const img = els.tagCoverPreview.querySelector("img");
  if (img) {
    img.addEventListener(
      "error",
      () => {
        els.tagCoverPreview.innerHTML = TAG_COVER_FALLBACK;
      },
      { once: true },
    );
  }
  if (hint != null) els.tagCoverHint.textContent = hint;
}

export function setTagNote(text, type = "info") {
  els.tagFormNote.hidden = !text;
  els.tagFormNote.textContent = text || "";
  els.tagFormNote.classList.toggle("is-error", type === "error");
}

export function setTagBusy(busy) {
  const value = Boolean(busy);
  els.tagTitle.disabled = value;
  els.tagArtist.disabled = value;
  els.tagAlbum.disabled = value;
  els.btnTagCover.disabled = value;
  els.btnTagCancel.disabled = value;
  els.btnTagSave.disabled = value;
  els.btnTagSave.textContent = value ? "Сохранение…" : "Сохранить";
}

/* --------------------------------------------------------------------------
   Toasts
   -------------------------------------------------------------------------- */

export function showToast(message, type = "info") {
  const toast = document.createElement("div");
  const iconName = type === "error" ? "alert" : type === "success" ? "check" : "note";
  toast.className = `toast${type === "error" ? " toast--error" : ""}`;
  toast.innerHTML = `${icon(iconName)}<span>${escapeHtml(message)}</span>`;
  els.toastStack.appendChild(toast);

  while (els.toastStack.children.length > 3) {
    els.toastStack.firstElementChild?.remove();
  }

  window.setTimeout(() => {
    toast.classList.add("is-leaving");
    window.setTimeout(() => toast.remove(), 240);
  }, 3600);
}
