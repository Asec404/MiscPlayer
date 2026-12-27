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

  /** Publish the current track to the OS media overlay (SMTC). */
  updateMediaMetadata: (metadata) => invoke("update_media_metadata", metadata),

  /** Publish playback status ("playing" | "paused" | "stopped") + position. */
  updateMediaPlayback: (status, position) =>
    invoke("update_media_playback", { status, position }),

  /** Exit the process after the frontend has flushed its config. */
  quitApp: () => invoke("quit_app"),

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
