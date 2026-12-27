// Controller for the tray hover mini-player (`tray.html`).
//
// The main window owns playback state and pushes snapshots through
// `update_tray_state`; this page renders them and forwards button presses,
// seeking and volume changes back to the main window.

import { api, isTauri } from "./api.js";
import { hydrateIcons, icon } from "./icons.js";
import { attachSlider, setSlider } from "./slider.js";
import { clamp, formatTime } from "./utils.js";

const ACCENTS = ["emerald", "violet", "amber", "ice"];

const $ = (id) => document.getElementById(id);

const els = {
  cover: $("trayCover"),
  title: $("trayTitle"),
  artist: $("trayArtist"),
  progress: $("trayProgress"),
  timeCurrent: $("trayTimeCurrent"),
  timeTotal: $("trayTimeTotal"),
  play: $("btnTrayPlay"),
  prev: $("btnTrayPrev"),
  next: $("btnTrayNext"),
  open: $("btnTrayOpen"),
  volume: $("trayVolume"),
  mute: $("btnTrayMute"),
  volumeSlider: $("trayVolumeSlider"),
};

let current = {
  trackId: "",
  hasTrack: false,
  title: "",
  artist: "",
  cover: null,
  duration: 0,
  position: 0,
  isPlaying: false,
  volume: 0.8,
  muted: false,
  accent: "emerald",
};

let seeking = false;
let seekPreview = 0;
let volumeDragging = false;
let renderedCover = null;
let renderedCoverSet = false;

function applyAccent(accent) {
  document.documentElement.dataset.accent = ACCENTS.includes(accent) ? accent : "emerald";
}

function renderCover() {
  const cover = current.cover || null;
  if (renderedCoverSet && cover === renderedCover) return;
  renderedCover = cover;
  renderedCoverSet = true;
  els.cover.replaceChildren();
  if (cover) {
    const img = document.createElement("img");
    img.src = cover;
    img.alt = "";
    img.draggable = false;
    img.addEventListener("error", () => {
      renderedCoverSet = false;
      current.cover = null;
      renderCover();
    });
    els.cover.append(img);
  } else {
    const fallback = document.createElement("span");
    fallback.className = "tray-cover__fallback";
    fallback.innerHTML = icon("note");
    els.cover.append(fallback);
  }
}

function renderMeta() {
  const hasTrack = Boolean(current.hasTrack);
  els.title.textContent = hasTrack ? current.title || "Без названия" : "Ничего не играет";
  els.title.title = els.title.textContent;
  els.artist.textContent = hasTrack ? current.artist || "Неизвестный исполнитель" : "MiscPlayer";
  els.artist.title = els.artist.textContent;

  els.play.innerHTML = icon(current.isPlaying ? "pause" : "play");
  els.play.title = current.isPlaying ? "Пауза" : "Воспроизвести";
  els.play.setAttribute("aria-label", els.play.title);

  const silent = Boolean(current.muted) || current.volume <= 0;
  els.mute.innerHTML = icon(silent ? "volumeMute" : "volume");
  els.mute.title = current.muted ? "Включить звук" : "Выключить звук";
  els.mute.setAttribute("aria-label", els.mute.title);
  els.mute.setAttribute("aria-pressed", String(Boolean(current.muted)));
  els.volume.classList.toggle("is-muted", Boolean(current.muted));
}

function renderProgress() {
  const dur = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : 0;
  const pos = seeking
    ? clamp(seekPreview, 0, dur || 0)
    : clamp(Number(current.position) || 0, 0, dur || 0);
  setSlider(
    els.progress,
    dur > 0 ? pos / dur : 0,
    `${formatTime(pos)} из ${formatTime(dur)}`,
  );
  els.timeCurrent.textContent = formatTime(pos);
  els.timeTotal.textContent = formatTime(dur);
}

function renderVolume() {
  if (volumeDragging) return;
  const volume = clamp(Number(current.volume) || 0, 0, 1);
  setSlider(els.volumeSlider, volume, `${Math.round(volume * 100)}%`);
}

function renderAll() {
  applyAccent(current.accent);
  renderCover();
  renderMeta();
  renderProgress();
  renderVolume();
}

function applyState(next) {
  if (!next || typeof next !== "object") return;
  current = { ...current, ...next };
  applyAccent(current.accent);
  renderMeta();
  renderProgress();
  renderVolume();
}

function applyCover(payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.trackId !== current.trackId) return;
  current.cover = payload.cover || null;
  renderCover();
}

async function refresh() {
  try {
    const full = await api.getTrayState();
    if (!full || typeof full !== "object") return;
    current = { ...current, ...full };
    renderAll();
  } catch (err) {
    console.warn("get_tray_state failed", err);
  }
}

function sendAction(action) {
  if (!isTauri) return;
  api.trayAction(action).catch((err) => console.warn("tray_popup_action failed", err));
}

function setHold(held) {
  if (!isTauri) return;
  api.trayHold(Boolean(held)).catch((err) => console.warn("tray_popup_set_hold failed", err));
}

function attachSliders() {
  attachSlider(els.progress, {
    step: () => (current.duration > 0 ? Math.max(1 / current.duration, 0.005) : 0.05),
    onStart: () => {
      seeking = true;
      seekPreview = clamp(Number(current.position) || 0, 0, current.duration || 0);
      setHold(true);
    },
    onInput: (fraction) => {
      const dur = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : 0;
      seekPreview = fraction * dur;
      els.timeCurrent.textContent = formatTime(seekPreview);
      els.progress.setAttribute(
        "aria-valuetext",
        `${formatTime(seekPreview)} из ${formatTime(dur)}`,
      );
    },
    onCommit: (fraction) => {
      const dur = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : 0;
      const target = clamp(fraction * dur, 0, dur);
      seeking = false;
      setHold(false);
      current.position = target;
      renderProgress();
      if (!isTauri) return;
      api.traySeek(target).catch((err) => console.warn("tray_popup_seek failed", err));
    },
  });

  attachSlider(els.volumeSlider, {
    step: 0.05,
    onStart: () => {
      volumeDragging = true;
      setHold(true);
    },
    onInput: (fraction) => {
      const volume = clamp(fraction, 0, 1);
      current.volume = volume;
      els.volumeSlider.setAttribute("aria-valuetext", `${Math.round(volume * 100)}%`);
      els.volume.classList.toggle("is-muted", Boolean(current.muted));
      if (!isTauri) return;
      api.traySetVolume(volume).catch((err) => console.warn("tray_popup_set_volume failed", err));
    },
    onCommit: (fraction) => {
      volumeDragging = false;
      setHold(false);
      const volume = clamp(fraction, 0, 1);
      current.volume = volume;
      if (!isTauri) return;
      api.traySetVolume(volume).catch((err) => console.warn("tray_popup_set_volume failed", err));
    },
  });
}

function bindButtons() {
  els.play.addEventListener("click", () => sendAction("toggle"));
  els.prev.addEventListener("click", () => sendAction("prev"));
  els.next.addEventListener("click", () => sendAction("next"));
  els.mute.addEventListener("click", () => sendAction("mute"));
  els.open.addEventListener("click", () => sendAction("show"));
}

async function init() {
  hydrateIcons();
  attachSliders();
  bindButtons();
  renderAll();

  if (!isTauri) return;

  try {
    await api.listen("tray-state", (state) => applyState(state));
    await api.listen("tray-cover", (payload) => applyCover(payload));
    await api.listen("tray-popup-shown", () => void refresh());
  } catch (err) {
    console.warn("tray popup listeners failed", err);
  }
  await refresh();
}

void init();
