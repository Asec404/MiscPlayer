// Thin wrapper around the Tauri v2 global JS API (`withGlobalTauri: true`).
// Every backend call lives here so the rest of the frontend never touches
// `window.__TAURI__` directly.

const tauri = window.__TAURI__;

/** True when the page runs inside the Tauri webview. */
export const isTauri = Boolean(tauri?.core?.invoke);

async function invoke(command, args) {
  if (!isTauri) {
    throw new Error("Tauri IPC недоступен: запустите приложение через `cargo tauri dev`");
  }
  return tauri.core.invoke(command, args);
}

export const api = {
  /** Persisted AppConfig (see src-tauri/src/config.rs). */
  getSavedConfig: () => invoke("get_saved_config"),

  /** Persist the full config object and return the sanitised copy. */
  saveConfig: (config) => invoke("save_config", { config }),

  /** Native folder picker → scan → config update. Resolves to null on cancel. */
  selectMusicFolder: () => invoke("select_music_folder"),

  /** Scan an absolute folder path → { folder, tracks, skipped }. */
  scanFolder: (path) => invoke("scan_folder", { path }),

  /** Resize the window to/from the 400x124 mini player. */
  setCompactMode: (enabled) => invoke("set_compact_mode", { enabled }),

  /** Toggle always-on-top and persist the flag. */
  setAlwaysOnTop: (enabled) => invoke("set_always_on_top", { enabled }),

  /** Whether MiscPlayer launches into the tray at Windows sign-in. */
  getAutostart: () => invoke("get_autostart"),

  /** Enable/disable autostart-to-tray; resolves to the actual state. */
  setAutostart: (enabled) => invoke("set_autostart", { enabled }),

  /** Hide the main window into the tray. */
  hideToTray: () => invoke("hide_to_tray"),

  /** Folder/file passed on the command line at startup (consumed once). */
  takeLaunchTarget: () => invoke("take_launch_target"),

  /** Open a folder or audio file as the library / current track. */
  openTarget: (path) => invoke("open_target", { path }),

  /** Move a track file to the Recycle Bin. */
  deleteTrack: (path) => invoke("delete_track", { path }),

  /** Show a track file in Windows Explorer (selected). */
  revealTrack: (path) => invoke("reveal_track", { path }),

  /** Publish the current track to the OS media overlay (SMTC). */
  updateMediaMetadata: (metadata) => invoke("update_media_metadata", metadata),

  /** Publish playback status ("playing" | "paused" | "stopped") + position. */
  updateMediaPlayback: (status, position) =>
    invoke("update_media_playback", { status, position }),

  /** Exit the process after the frontend has flushed its config. */
  quitApp: () => invoke("quit_app"),

  /** Update the tray tooltip with the current track (null resets it). */
  updateTrayTooltip: (text) => invoke("update_tray_tooltip", { text }),

  /** Push the current playback snapshot to the tray hover mini-player. */
  updateTrayState: (state) => invoke("update_tray_state", { state }),

  /** Latest tray mini-player snapshot (used when the popup opens). */
  getTrayState: () => invoke("get_tray_state"),

  /** Keep the popup open while a slider drag is in progress. */
  trayHold: (held) => invoke("tray_popup_set_hold", { held }),

  /** Send a tray mini-player action: "toggle" | "next" | "prev" | "mute" | "show". */
  trayAction: (action) => invoke("tray_popup_action", { action }),

  /** Seek from the tray mini-player (seconds). */
  traySeek: (position) => invoke("tray_popup_seek", { position }),

  /** Set output volume (0..1) from the tray mini-player. */
  traySetVolume: (volume) => invoke("tray_popup_set_volume", { volume }),

  /** Write tracks as an extended M3U8 playlist. */
  exportM3u: (path, tracks) => invoke("export_m3u", { path, tracks }),

  /** Application version from the backend. */
  getAppVersion: () => invoke("get_app_version"),

  /** Ask GitHub for the latest release (never downloads anything). */
  checkForUpdates: () => invoke("check_for_updates"),

  /** Open an http(s) URL in the default browser. */
  openExternalUrl: (url) => invoke("open_external_url", { url }),

  /** Show the application data folder (config, history, caches). */
  openDataFolder: () => invoke("open_data_folder"),

  /** Whether the "Открыть в MiscPlayer" Explorer context-menu item is set. */
  getExplorerIntegration: () => invoke("get_explorer_integration"),

  /** Add/remove the Explorer context-menu item (HKCU). */
  setExplorerIntegration: (enabled) => invoke("set_explorer_integration", { enabled }),

  /** Recorded listening sessions (oldest first). */
  getHistory: () => invoke("get_history"),

  /** Start a playback session → created history entry. */
  historyStart: (entry) => invoke("history_start", entry),

  /** Update/finalise a playback session. */
  historyFinish: (id, listened, completed) =>
    invoke("history_finish", { id, listened, completed }),

  /** Remove all recorded listening sessions. */
  clearHistory: () => invoke("clear_history"),

  /** Fetch synced/plain lyrics (local .lrc → cache → LRCLIB). */
  getLyrics: (trackId, title, artist, album, duration, force = false) =>
    invoke("get_lyrics", { trackId, title, artist, album, duration, force }),

  /** Rewrite tags/cover of an audio file and return the re-read track. */
  updateTrackTags: (path, title, artist, album, coverPath = null) =>
    invoke("update_track_tags", { path, title, artist, album, coverPath }),

  /** Read a picked cover image as a data URI for the tag-editor preview. */
  previewCover: (path) => invoke("preview_cover", { path }),

  /** Native save-file dialog → absolute path or null on cancel. */
  saveFileDialog: (options) =>
    isTauri ? tauri.dialog.save(options) : Promise.resolve(null),

  /** Native open-file dialog → selected path(s) or null on cancel. */
  openFileDialog: (options) =>
    isTauri ? tauri.dialog.open(options) : Promise.resolve(null),

  /** Listen for native file/folder drops onto the window. Returns an unlisten fn. */
  onDragDropEvent: (handler) => {
    const win = isTauri ? tauri.window.getCurrentWindow() : null;
    return win ? win.onDragDropEvent(handler) : Promise.resolve(() => {});
  },

  /** Turn an absolute file path into an asset-protocol URL for <audio>. */
  convertFileSrc: (path) => (isTauri ? tauri.core.convertFileSrc(path) : path),

  /** Listen for a backend event (`player-action`). Returns an unlisten fn. */
  listen: (event, handler) =>
    isTauri
      ? tauri.event.listen(event, (message) => handler(message.payload))
      : Promise.resolve(() => {}),

  /** Current Tauri window handle (for minimise etc.). */
  currentWindow: () => (isTauri ? tauri.window.getCurrentWindow() : null),
};
