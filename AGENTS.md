# AGENTS.md

Guidance for coding agents and maintainers working on **MiscPlayer** — a local desktop music player built with **Tauri v2** (Rust backend) and **vanilla HTML/CSS/ES modules** (no npm, no frontend bundler).

---

## 1. Project at a glance

- Root: repository root (`MiscPlayer/`).
- Frontend: `src/` — served as static files directly (`build.frontendDist = "../src"` in `src-tauri/tauri.conf.json`). There is no `devUrl`, no `package.json`, no build step. After editing `src/**`, restart `cargo tauri dev` (or rebuild) — there is no HMR.
- Backend: `src-tauri/` — Rust crate `miscplayer` (lib `miscplayer_lib`), Tauri 2.13, identifier `com.miscplayer.desktop`, window label `main`.
- UI language: **Russian**. EQ preset names stay in English (`Flat`, `Bass Boost`, `Vocal`, `Electronic`, `Rock`), with `"custom"` used as the stored preset id after manual band edits.
- Global JS API: `app.withGlobalTauri = true`, so the frontend uses `window.__TAURI__.*` (`core.invoke`, `core.convertFileSrc`, `event.listen`, `window.getCurrentWindow`). All access to it is isolated in `src/js/api.js`.

### Commands

```powershell
cargo check --manifest-path src-tauri/Cargo.toml   # fast type-check of the backend
cargo tauri dev                                    # run in development
cargo tauri build --no-bundle                      # release exe → src-tauri/target/release/miscplayer.exe
Get-Content -Raw file.js | node --input-type=module --check   # syntax-check a JS module (PowerShell)
```

The release profile (`lto`, `opt-level = "s"`, `codegen-units = 1`, `panic = "abort"`, `strip`) makes full builds slow (minutes). Use `cargo check` while iterating.

---

## 2. Architecture

### 2.1 Backend — `src-tauri/src/`

| File | Responsibility |
| --- | --- |
| `main.rs` | Thin binary entry: calls `miscplayer_lib::run()`. Windows subsystem attribute lives here. |
| `lib.rs` | Builds the Tauri app: registers the single-instance plugin **first** (`tauri-plugin-single-instance`: a second launch shows/unminimizes/focuses the existing `main` window, forwards an optional folder/file argument as `open-target`, and exits), then `tauri-plugin-autostart` (with the `--minimized` arg), dialog + global-shortcut plugins, the `invoke_handler` list and `setup` (loads config, manages `AppState`, creates SMTC `MediaState`, registers media keys, creates tray, spawns `library_watch`, shows the window unless `--minimized` was passed). The window is created hidden (`"visible": false` in `tauri.conf.json`) so autostart starts silently in the tray; a normal launch shows it in `setup`. There is no `on_window_event` interception: closing the window (titlebar `×` or OS close) exits the process normally. |
| `config.rs` | `AppConfig` (serde `camelCase`, `#[serde(default)]`), `sanitized()` normalisation, `AppState { config: Mutex<AppConfig>, config_path, main_window_size: Mutex<Option<(f64, f64)>>, pending_open: Mutex<Option<String>> }` (+ `data_dir()` = parent of `config_path`, `set_pending_open`/`take_pending_open` for the CLI target), `load_config`, `write_config`. Config file: `app_data_dir()/config.json` = `%APPDATA%\com.miscplayer.desktop\config.json`. |
| `models.rs` | `Track`, `ScanResult` and `OpenTargetResult` (all `#[serde(rename_all = "camelCase")]`). `OpenTargetResult` = `ScanResult` fields + `targetTrackId: Option<String>` for a file opened from the CLI. |
| `scanner.rs` | Recursive scan with `walkdir`, tag/cover extraction with `lofty` 0.26. The container is sniffed from the file content via `Probe::open(path)?.guess_file_type()?.read()` (not from the extension), so mislabelled files — e.g. an MP4/M4A renamed to `.mp3` — are parsed correctly. Missing title/artist are derived from the file name (`strip_youtube_markers`, `parse_file_stem`, `split_script_artist`): trailing `(youtube)`/`_youtube` markers are stripped; `" - "`/`" – "`/`" — "` splits are resolved using artists known from real tags (so both `Artist - Title` and `Title - Artist` work), falling back to YouTube's `Title - Artist` order; underscore names whose last word is in a different script than the rest are split into title/artist. Unit tests live in `#[cfg(test)] mod tests` in the same file (`cargo test --manifest-path src-tauri/Cargo.toml --lib scanner`). Supported extensions: `mp3`, `flac`, `ogg`, `wav`, `m4a`. Covers are embedded as base64 data URIs (max 4 MB). Missing title → file stem; missing artist → `"Неизвестный исполнитель"`. If a track has no embedded cover, `scan_folder` looks up a local folder image in the file's directory (`cover`, `folder`, `front`, `album`, `artwork`, `thumb` × `jpg/jpeg/png/webp/bmp`, case-insensitive, cached per directory; MIME sniffed from magic bytes) before `metadata::enrich_tracks` runs when `cache_dir` is `Some` (commands pass `AppState::data_dir()`); tracks are then sorted by artist, then title. |
| `metadata.rs` | Online enrichment of missing covers/albums via the public Deezer API (`ureq` 3, `native-tls` feature, 6 parallel workers, 8 s global / 4 s connect timeouts, circuit breaker after 4 consecutive failures). Only fills empty `album` / missing `cover` — real tags always win. Matching is strict (`artist_score` + `title_score`: exact after normalising case/punctuation/`ё`, `(Prod. …)`/`(feat. …)` suffixes, bracketed groups; same-name album gets a bonus). Fallback for search misses: `album_fallback` looks up the artist's albums whose titles are already known in the library (tags + cached results) and checks the album's track list. Cache: `<app_data_dir>/metadata-cache.json` (keyed by track id, stores `artist`, `title`, `album`, cover file name, `searched`) and `<app_data_dir>/covers/<fnv64>.jpg`; cache entries are invalidated when artist/title change or the cover file disappears. Definitive "not found" is cached (`searched: true`), network failures are not. Unit tests: `cargo test --manifest-path src-tauri/Cargo.toml --lib metadata`. |
| `commands.rs` | All `#[tauri::command]` handlers (see table below). `set_compact_mode` handles the resizable-width mini player, `open_target` grants asset scope for a CLI folder/file and scans it, `get_autostart` / `set_autostart` wrap `tauri-plugin-autostart`, `update_media_*` push SMTC state. |
| `library_watch.rs` | Background polling watcher (thread `library-watch`, every 2.5 s): reads `AppState` config; when `autoRefresh` is on and a `musicFolder` is set, computes an order-independent signature of supported audio files (path + size + mtime via `DefaultHasher`, wrapping addition) and emits `library-changed` when it changes. First tick per folder only records the baseline; missing/unavailable folders are skipped without clearing the baseline. Unit tests for the signature live in the module. |
| `media.rs` | Windows SMTC (system media overlay) via `souvlaki` 0.9.3 (`default-features = false`). `create(app)` builds `MediaControls` for the main window's HWND (best-effort: failures are logged as `[media] …` and leave the state empty), stores `MediaState { controls, data_dir, cover_path }`, and forwards `MediaControlEvent`s to the frontend: `Play`/`Pause`/`Toggle`/`Next`/`Previous`/`Stop` → `player-action` (`"play" | "pause" | "toggle" | "next" | "prev" | "stop"`), `SetPosition` → `media-seek`, `SeekBy` → `media-seek-by`, `Raise` → show/unminimize/focus. `set_metadata` writes a `data:image/...;base64` cover into `<app_data_dir>/smtc-cover-<fnv64>.<ext>` (file URI for SMTC; previous file removed after the new one is accepted) and publishes title/artist/album/duration; `set_playback` publishes Playing/Paused/Stopped with a `MediaPosition`. |
| `shortcuts.rs` | `plugin()` builds `tauri-plugin-global-shortcut` with a handler that maps pressed `MediaPlayPause` / `MediaTrackNext` / `MediaTrackPrevious` to `player-action` events `"toggle"` / `"next"` / `"prev"`. `register()` registers the three shortcuts (non-fatal on failure). |
| `tray.rs` | Tray icon (`miscplayer-tray`) with menu items: Play / Pause, Следующий трек, Предыдущий трек, «Автозапуск в трей» (`CheckMenuItem`, checked from `autolaunch().is_enabled()`), «Показать плеер», Выход. Toggling autostart calls `enable()`/`disable()`, updates the check mark and emits `autostart-changed` (`bool`). Left click and «Показать плеер» call `show_window` (`show` + `unminimize` + `set_focus`). Playback/quit items emit `player-action`. |

#### Tauri commands (contract with `src/js/api.js`)

| Command | JS invoke args | Returns |
| --- | --- | --- |
| `get_saved_config` | — | `AppConfig` |
| `save_config` | `{ config }` | sanitised `AppConfig` |
| `select_music_folder` | — | `ScanResult \| null` (null when cancelled) |
| `scan_folder` | `{ path }` | `ScanResult` |
| `set_compact_mode` | `{ enabled }` | `AppConfig` |
| `set_always_on_top` | `{ enabled }` | `AppConfig` |
| `hide_to_tray` | — | `()` |
| `get_autostart` | — | `bool` (from `autolaunch().is_enabled()`) |
| `set_autostart` | `{ enabled }` | `bool` (actual state after `enable()`/`disable()`) |
| `take_launch_target` | — | `string \| null` (CLI folder/file, consumed once) |
| `open_target` | `{ path }` | `OpenTargetResult` (`folder`, `tracks`, `skipped`, `targetTrackId`) |
| `update_media_metadata` | `{ title, artist, album, cover, duration }` | `()` (SMTC) |
| `update_media_playback` | `{ status, position }` | `()` (SMTC; status `playing \| paused \| stopped`) |
| `quit_app` | — | exits process (`app.exit(0)`) |

Adding/renaming a command requires updating **both** `lib.rs`'s `generate_handler!` list and `src/js/api.js`.

#### Backend → frontend events

- `player-action`, payload is a string: `"toggle"` (media key, tray menu, SMTC Toggle), `"play"` / `"pause"` / `"stop"` (SMTC), `"next"` / `"prev"` (media keys, tray menu, SMTC), `"quit"` — tray "Выход": the frontend flushes config (`save_config`) and then calls `quit_app`.
- `media-seek` (seconds, number) and `media-seek-by` (delta in seconds, number) — SMTC timeline seek.
- `library-changed` (empty payload) — emitted by `library_watch`; the frontend debounces (~1.2 s) and rescans silently (`refreshLibrary({ auto: true })`).
- `open-target` (absolute path string) — second launch passed a folder/file; frontend calls `open_target` and plays the file when `targetTrackId` is set.
- `autostart-changed` (`bool`) — tray autostart item toggled; frontend updates the settings switch.

Startup flow: the window is created with `"visible": false`. `setup` parses `std::env::args()`: `extract_target_arg` picks the first non-flag argument and stores it via `AppState::set_pending_open` (frontend calls `take_launch_target` once at the end of `init`), `--minimized` (passed by autostart) keeps the window hidden, otherwise `setup` calls `window.show()` + `set_focus()`. Autostart plugin: `tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--minimized"]))`; it is Rust-only (no JS plugin package, no capability needed).

Window controls: the titlebar **Minimize** button calls `hide_to_tray` (`window.hide()`) — the window disappears from the taskbar while playback continues in the background; the tray icon's left click and the «Показать плеер» menu item bring it back (`show` + `unminimize` + `set_focus`). The titlebar **Close** button flushes the config (`save_config` with the current position/volume) and then calls `quit_app` (`app.exit(0)`). Do not re-add a `CloseRequested` + `prevent_close()` handler: closing the window by any means (titlebar `×`, Alt+F4, OS) must terminate the app. The tray «Выход» item goes through the same `"quit"` round-trip (`player-action: "quit"`).

#### Compact mode (`set_compact_mode`)

- The mini player height is fixed at **124 px** (`COMPACT_HEIGHT`); its width is resizable between **360 and 720 px** (`COMPACT_MIN_WIDTH` / `COMPACT_MAX_WIDTH`), clamped to the monitor's work area width. The last width is persisted in `AppConfig::compactWidth` (sanitised 360..=720, default 400).
- Entering: if not already compact, unmaximizes the window and remembers the current logical inner size in `AppState::main_window_size`; captures the current monitor; sets `set_resizable(true)`, `set_min_size(Some(min_width, 124))`, `set_max_size(Some(max_width, 124))` (min == max height locks height while allowing width drags), resizes to `(config.compact_width, 124)` and clamps the window into that monitor's work area; sets `compact = true` and stores the clamped target width in `compactWidth`.
- Leaving: reads the mini player's current logical inner width (clamped 360..720) and saves it to `compactWidth`, clears the max size (`set_max_size(None)`), resolves the monitor where the mini player currently sits (falling back to primary), restores min size **820×540** (capped to the monitor's usable area), resizes to the remembered size (default 1180×760, clamped to ≥ 820×540 and to the work area) and clamps the top-left corner into that monitor's work area. The monitor is captured **before** resizing so a mini player parked at the right edge of a monitor expands within that monitor instead of spilling onto a neighbour.
- The frontend mirrors this with the `body.is-compact` CSS class and calls `set_compact_mode(true)` on startup when `config.compact === true`. While compact, only the left/right `.resize-handle`s are visible (`body.is-compact .resize-handle--w/-e`), and `window.onResized` → `syncCompactWidth()` writes the new logical width into `state.config.compactWidth` and saves it (guarded by `applyingCompact` while the mode switch itself is resizing). The frontend adopts `compactWidth` from the `AppConfig` returned by `set_compact_mode`.

### 2.2 Frontend — `src/`

```
src/
├─ index.html          markup; static [data-icon] slots; IDs consumed by ui.js
├─ assets/logo.svg     titlebar logo
├─ css/base.css        tokens, accent palettes (html[data-accent]), scrollbar, resize handles, titlebar
├─ css/layout.css      topbar, library list, empty states, player bar, compact mode
├─ css/components.css  buttons, search, accent dots, segmented tabs, sliders, EQ panel, settings popover, toasts
└─ js/
   ├─ api.js           wrapper around window.__TAURI__; only module touching __TAURI__
   ├─ utils.js         formatTime, formatTotalDuration, escapeHtml, normalizeText, clamp, basename, pluralRu, tracksLabel, debounce
   ├─ icons.js         PATHS map, icon(name), hydrateIcons(root)
   ├─ slider.js        attachSlider(element, opts) → { set, get }; also stored as element.__slider; setSlider(el, value, text)
   ├─ engine.js        EQ_BANDS, EQ_PRESETS, EQ_MIN_DB/MAX_DB, AudioEngine
   ├─ visualizer.js    Visualizer (canvas spectrum, rAF gated by play state + visibility + focus)
   ├─ equalizer.js     EqualizerUI (preset chips + 5 vertical sliders; emits callbacks, owns no app state)
   ├─ ui.js            els (DOM refs) + pure view-update functions (incl. settings/sleep UI)
   └─ main.js          state, event wiring, playback logic, config persistence, SMTC sync, sleep timer, bootstrap
```

Dependency direction: `main.js` orchestrates `api`, `engine`, `visualizer`, `equalizer`, `slider`, `ui`, `utils`. `ui.js` imports `icons.js`, `slider.js`, `utils.js` only. `engine.js`, `visualizer.js`, `equalizer.js`, `slider.js`, `icons.js`, `utils.js` must stay free of app state and of `window.__TAURI__` (only `api.js` touches Tauri).

#### Key frontend contracts

- **Element IDs:** `ui.js` resolves every element once via `$("id")`. If you rename/add an ID in `index.html`, update `els` in `ui.js`. `els.progressSlider` / `els.volumeSlider` are updated through `setSlider(el, fraction, ariaText)` (from `slider.js`), never via `el.set(...)`.
- **Icons:** markup uses `<span data-icon="name"></span>`; `hydrateIcons()` fills them at startup. Dynamic templates call `icon(name)` directly. Icon names live in `src/js/icons.js` (`play`, `pause`, `next`, `prev`, `shuffle`, `repeat`, `heart`, `heartOutline`, `volume`, `volumeMute`, `folder`, `refresh`, `search`, `close`, `minimize`, `maximize`, `restore`, `compact`, `expand`, `pin`, `eq`, `note`, `reset`, `grip`, `alert`, `check`, `settings`).
- **Slider:** `attachSlider(element, { orientation, step, onStart, onInput, onCommit })` uses pointer events with pointer capture and sets CSS variable `--value` (0..1). Vertical sliders (EQ bands) map `--value` bottom-up. Keyboard: arrows/PageUp/PageDown/Home/End; `step` may be a number or a function returning a fraction. Sliders stop key propagation so arrow keys don't trigger global player shortcuts while a slider is focused.
- **State:** `state` in `main.js` holds `config` (mirrors `AppConfig`), `tracks`, `trackIndex` (Map id→index), `favorites` (Set), `filter` (`"all" | "favorites"`), `query`, `currentIndex`, `isPlaying`, `isFullscreen`, `isMaximized`, `seeking`, `seekPreview`, `folder`, `skipped`, `loading`, `sleepFade` (multiplier 0..1 applied to engine volume by the sleep-timer fade). Module-level: `applyingCompact`, `settingsOpen`, `sleepTimer`, `lastMediaDuration`. `state.config.favorites` is derived from the Set inside `configSnapshot()`.
- **Persistence:** `saveConfigSoon()` debounces `save_config` by 400 ms; `persistNow()` writes immediately (used by `pagehide`, `beforeunload`, `visibilitychange`, quit). Track position is also saved during playback roughly every 5 s.
- **Track identity:** `track.id === track.path` (absolute path). `<audio>` keeps the loaded track id in `audio.dataset.trackId`.
- **Track reordering (drag-and-drop):** rows are `draggable="true"` with a `.track__grip` handle only when `canReorderTracks()` is true (`filter === "all"` and the search query is empty; `ui.renderTrackList` gets `reorderable` and toggles `.is-reorderable` on `#trackList`). Delegated `dragstart`/`dragend` listeners on `#trackList` and `dragover`/`drop`/`dragleave` listeners on `#list` (the scroll container) show `.is-drop-before` / `.is-drop-after` accent lines and `.is-dragging` (opacity 0.4) on the source row. While a drag is active, a `requestAnimationFrame` loop (`stepDragAutoScroll`) auto-scrolls `#list` when the pointer is within 56 px of its top/bottom edge (up to 18 px per frame, proportional to proximity; `dragPointer` is refreshed by `dragover` on `#list` and on `document` so scrolling continues even when the cursor leaves the list). After each scroll step the drop marker is refreshed via `document.elementFromPoint`, and `drop` resolves the target row the same way, so a track can be dragged far beyond the visible rows in one gesture. `moveTrack(dragId, targetId, after)` splices `state.tracks`, then `commitTrackOrder(previousId)` rebuilds `state.trackIndex`, moves `state.currentIndex` to the playing track's new index (so Next/Prev follow the new queue when shuffle is off), refills the shuffle bag, writes `state.config.trackOrder = state.tracks.map(t => t.id)`, re-renders (renumbering rows) and saves. `btnResetOrder` («Сбросить порядок», hidden when the list is already in scanner order) calls `resetTrackOrder()` which sorts by artist/title/fileName using the same lowercase code-unit comparison as the Rust scanner. `applyScanResult` mirrors the resulting order into `state.config.trackOrder`.
- **Compact mode UI:** the mini player is a 28px titlebar plus a 96px player, fixed height **124 px**, resizable width **360…720 px**. `body.is-compact` hides topbar/content/EQ/settings/toasts, the titlebar brand (logo + name), Maximize and the Settings pill (`#btnSettings`), makes `.titlebar__drag` fill the left side (flex order 1) and moves `.titlebar__tools` (order 2) next to `.titlebar__actions` (order 3) on the right; both remaining pills (`btnCompact` exit button with the `expand` icon and `btnPin`) become 24×24 icon-only square buttons, and the caption buttons shrink to 34px wide. Only the left/right `.resize-handle`s (`--w`/`--e`, 6px wide, starting below the 28px titlebar) stay visible in compact mode; `set_compact_mode` locks height via min == max height and allows width drags, and `syncCompactWidth()` persists the resulting width to `compactWidth` on `window.onResized`. `updateCompactUI` swaps the compact pill icon/label and sets its tooltip to «Вернуть обычный вид»; always-on-top stays toggleable in mini mode. The player is a three-column/two-row grid (`now controls volume` / `progress progress progress`): `.player__now` stays a flex row (strict 48×48 square cover with `object-fit: cover`, `border-radius: 6px`, no background/border/shadow + ellipsized title/artist), `.player__center` becomes `display: contents`, `.player__controls` keeps only Prev / 36×36 Play-Pause / Next, and `.compact-volume` (hidden outside compact mode) adds the mute button (`btnCompactMute`, 24×24) plus a 56px horizontal slider (`compactVolumeSlider`) on the right of the controls. Both volume sliders share `setVolume`/`toggleMute`/`updateVolumeUI`, so they stay in sync with the main volume control and the Web Audio `GainNode`, and persist via `saveConfigSoon`; a non-passive `wheel` listener on `#compactVolume` changes volume by ±5% per notch. `.player__progress` spans the full width with 10px timers on both sides. Exact vertical budget: 12px top padding + 48px cover + 12px gap + 16px progress + 8px bottom padding = 96px, so no empty space or scrollbar appears. The titlebar icons are centered via flex spans + `line-height: 1`; the `minimize` icon is a centered 10×2 stroke inside the 24×24 viewBox. The visualizer canvas is `display:none` in compact mode; `visualizer.refresh()` is called after leaving compact mode. Entering compact mode exits fullscreen first (`applyCompact` calls `setFullscreen(false)`), closes the settings/EQ popovers and `set_compact_mode` unmaximizes the window before shrinking it, since fullscreen/maximized and the mini player are mutually exclusive.
- **Settings popover (`#settingsPanel`):** opened by `btnSettings` (pill «Настройки» with the `settings` icon) and closed by `btnSettingsClose`, outside `pointerdown`, `Esc`, or entering compact mode. Contains: `switchAutostart` (checkbox styled as `.switch`; on change calls `changeAutostart` → `api.setAutostart`, UI reflects the OS state returned; `syncAutostartFromOS()` refreshes it when the panel opens and on startup; tray `autostart-changed` also updates it), `switchAutoRefresh` (writes `state.config.autoRefresh` + saves), and `sleepOptions` chips (`data-sleep="off|15|30|60|end"`) + `sleepStatus` label. `ui.setSettingsOpen(open)` toggles `hidden`, `.is-active` on the pill and `aria-expanded`; `ui.updateAutostartUI`, `ui.updateAutoRefreshUI`, `ui.updateSleepUI({ mode, label, active })` update controls. `updateSleepUI` also toggles `.has-timer` on `btnSettings` (an accent dot) and updates its tooltip.
- **Sleep timer (`armSleepTimer`, `clearSleepTimer`, `startSleepFade`):** transient (not persisted). `"15" | "30" | "60"` arm a 1 s interval (`sleepTimer = { mode, endsAt, tickId, fadeId, fading }`) showing `Остановка через mm:ss`; at zero it fades `state.sleepFade` from 1 to 0 over `SLEEP_FADE_MS` (4 s, 50 ms interval) via `engine.setVolume(config.volume * sleepFade)`, pauses the audio, restores the fade and clears the timer. `"end"` stops after the current track's `ended` event (the `ended` listener calls `finishPlaylist()` + toast instead of `nextTrack`). Choosing another mode or «Выкл» cancels intervals and restores volume immediately. If the track ends while fading, playback stops instead of advancing.
- **Auto-refresh & CLI target:** `api.listen("library-changed")` → debounced `handleLibraryChanged()` (skips when `autoRefresh` is off or no folder; retries in 1.5 s while `state.loading`) → `refreshLibrary({ auto: true })` (info toast, no error toast). `openTargetFromPath(path)` calls `api.openTarget`, applies the scan result (preserving playback when the folder is unchanged) and plays `targetTrackId`; it is used for the `open-target` event and once at the end of `init` for `api.takeLaunchTarget()`.
- **SMTC sync:** `syncMediaMetadata(track | null)` invokes `update_media_metadata` (called in `loadTrack`, `onLoadedMetadata` when duration was unknown, `resetPlaybackState(null)`); `syncMediaPlayback()` invokes `update_media_playback` with `"playing" | "paused" | "stopped"` and the current/seek-preview position (called from `onPlay`, `onPause`, `seekTo` when not dragging, `onTimeUpdate` every ~5 s, `finishPlaylist`, `resetPlaybackState`, `loadTrack` when not autoplaying, and the `"stop"` action). `handlePlayerAction` handles `toggle`, `play`, `pause`, `stop`, `next`, `prev`, `quit`; `media-seek` / `media-seek-by` map to `seekTo` / `seekBy`.
- **Fullscreen UI:** there is no titlebar fullscreen button; `F11` calls `toggleFullscreen()` (`window.setFullscreen` / `window.isFullscreen`) from anywhere, and `Esc` exits when the settings and EQ panels are closed. `ui.updateFullscreenUI(fullscreen)` only toggles `body.is-fullscreen` (hides resize handles). Fullscreen is window state only and is not persisted in `AppConfig`.
- **Maximize / Restore UI:** `btnMaximize` is the middle standard caption button and calls `toggleMaximize()` (`window.toggleMaximize()` then `window.isMaximized()`); double-clicking the titlebar brand or `.titlebar__drag` also toggles maximize (clicks on `.titlebar__btn` / `.titlebar__pill` are excluded). `window.onResized` calls `syncMaximizeUI()` and `syncCompactWidth()` so Win+Up, snapping and other OS changes update the icon and mini-player width. `ui.updateMaximizeUI(maximized)` toggles `body.is-maximized` (hides resize handles), swaps `maximize`/`restore` and updates title/aria-pressed. Not persisted in `AppConfig`.
- **In-window shortcuts** (`onGlobalKeydown` in `main.js`): `F11` toggle fullscreen (works even in inputs), `Esc` closes the settings popover (even from a switch input), otherwise the EQ panel, otherwise exits fullscreen; `Space` toggle (ignored in inputs/textareas/selects/contenteditable), `←/→` ±5 s, `↑/↓` ±5 % volume, `M` mute, `Ctrl+F` focus+select search. Input-specific handling (search field) stops propagation before these fire.

---

## 3. Tauri plugins, permissions, capabilities

`src-tauri/capabilities/default.json` applies to window `main` and lists every permission the webview is allowed to use:

- `core:default`
- `core:window:allow-start-dragging` (titlebar `data-tauri-drag-region`)
- `core:window:allow-start-resize-dragging` (custom `.resize-handle` divs, `data-resize="North|NorthEast|East|SouthEast|South|SouthWest|West|NorthWest"` — exact Rust `ResizeDirection` variant names)
- `core:window:allow-minimize`, `core:window:allow-close`, `core:window:allow-hide`, `core:window:allow-show`, `core:window:allow-set-focus`
- `core:window:allow-set-size`, `core:window:allow-set-min-size`, `core:window:allow-set-max-size`, `core:window:allow-set-resizable`, `core:window:allow-set-always-on-top`, `core:window:allow-is-always-on-top`, `core:window:allow-set-fullscreen`, `core:window:allow-is-fullscreen`, `core:window:allow-toggle-maximize`, `core:window:allow-is-maximized`, `core:window:allow-inner-size`, `core:window:allow-outer-position`, `core:window:allow-set-position`, `core:window:allow-scale-factor`
- `core:event:allow-listen`, `core:event:allow-unlisten`, `core:event:allow-emit`
- `dialog:default` (`tauri-plugin-dialog`, folder picker)
- `global-shortcut:default` (`tauri-plugin-global-shortcut`)

Rules:

1. **Every** JS-side Tauri API call needs its matching `core:*` permission here. Backend Rust calls (e.g. `window.set_size`, `window.hide`, `app.asset_protocol_scope()`) do not need capabilities.
2. There is **no** asset permission in capabilities — the asset protocol in Tauri v2 is not governed by ACL permissions. It is controlled solely by `app.security.assetProtocol` in `tauri.conf.json` plus the runtime scope.
3. Cargo features must match `tauri.conf.json`: `protocol-asset` (for `assetProtocol.enable`), `tray-icon`, `image-png` are enabled on the `tauri` dependency in `Cargo.toml`. Removing one while the config still needs it fails the build with "The `tauri` dependency features on the `Cargo.toml` file does not match the allowlist".
4. Plugin registration happens in `lib.rs` (`tauri_plugin_single_instance::init(...)` first, then `tauri_plugin_autostart::init(...)`, `tauri_plugin_dialog::init()`, `shortcuts::plugin()`). Adding a new plugin requires: crate in `Cargo.toml`, `.plugin(...)` in `lib.rs`, and its permission in `capabilities/default.json` if the frontend calls it directly. The single-instance and autostart plugins are Rust-only (no capability, no JS package); the single-instance callback calls `window.show()`, `unminimize()` and `set_focus()` on `main` and emits `open-target` when a non-flag argument was passed; autostart is accessed through the `get_autostart` / `set_autostart` commands and `ManagerExt::autolaunch()` in `tray.rs`.
5. `tauri-plugin-autostart` (`auto-launch` 0.6.1 crate on Windows, default "dynamic" mode) writes `HKLM\Software\Microsoft\Windows\CurrentVersion\Run` when the process can write to the machine hive (elevated), otherwise falls back to `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, with the current exe and the `--minimized` argument; it also sets the value's "enabled" flag under `…\Explorer\StartupApproved\Run` and treats a disabled Task Manager entry as off. The value points at `current_exe()`, so moving the exe requires toggling autostart again. It requires Rust ≥ 1.90 (toolchain is 1.101). `souvlaki` 0.9.3 is used with `default-features = false`; on Windows it pulls `windows` 0.62 (Foundation, Media, Win32_Foundation, Win32_System_WinRT, Storage_Streams) and needs the main window HWND via `WebviewWindow::hwnd()`.
6. Capabilities are validated at compile time (inside `tauri::generate_context!`), so an invalid permission identifier fails `cargo check`.
7. `syncCompactWidth()` calls `window.innerSize()` + `window.scaleFactor()` from JS (`core:window:allow-inner-size`, `core:window:allow-scale-factor` are already granted); `window.onResized` uses the event permissions. The settings panel and tray call only custom commands, which need no capability.

---

## 4. JSON config format

File: `%APPDATA%\com.miscplayer.desktop\config.json` (written pretty-printed by `write_config`).

```json
{
  "musicFolder": "C:\\Users\\User\\Music",
  "volume": 0.8,
  "muted": false,
  "lastTrack": "C:\\Users\\User\\Music\\Artist\\Track.flac",
  "position": 42.5,
  "accent": "emerald",
  "favorites": ["C:\\Users\\User\\Music\\Artist\\Track.flac"],
  "trackOrder": ["C:\\Users\\User\\Music\\Artist\\Track.flac", "C:\\Users\\User\\Music\\Artist\\Other.mp3"],
  "eqPreset": "Rock",
  "eqBands": [4.0, 2.0, -2.0, 3.0, 4.0],
  "repeat": "off",
  "shuffle": false,
  "alwaysOnTop": false,
  "compact": false,
  "compactWidth": 400,
  "autoRefresh": true
}
```

| Field | Type | Default | Sanitisation (`AppConfig::sanitized`) |
| --- | --- | --- | --- |
| `musicFolder` | `string \| null` | `null` | `""` → `null` |
| `volume` | `f32` | `0.8` | clamped 0..1; non-finite → 0.8 |
| `muted` | `bool` | `false` | — |
| `lastTrack` | `string \| null` | `null` | track id (absolute path) |
| `position` | `f64` | `0.0` | negative/non-finite → 0.0 (seconds) |
| `accent` | `string` | `"emerald"` | one of `emerald`, `violet`, `amber`, `ice` |
| `favorites` | `string[]` | `[]` | deduplicated, order preserved; unknown ids pruned on scan |
| `trackOrder` | `string[]` | `[]` | deduplicated, empty strings dropped. User-defined queue order (track ids = absolute paths). `scan_folder` / `select_music_folder` sort the scan result by it via `apply_track_order` (stable): listed ids first in that order, unknown/new files appended at the end in scanner order (artist, title, fileName). Empty → default alphabetical order. The frontend mirrors the resulting order after every scan/reorder and resets it to the alphabetical order on «Сбросить порядок». |
| `eqPreset` | `string` | `"Flat"` | non-empty (`Flat`, `Bass Boost`, `Vocal`, `Electronic`, `Rock`, or `custom`) |
| `eqBands` | `f32[5]` | `[0,0,0,0,0]` | truncated/padded to 5, each clamped −12..12, non-finite → 0 |
| `repeat` | `string` | `"off"` | one of `off`, `all`, `one` |
| `shuffle` | `bool` | `false` | — |
| `alwaysOnTop` | `bool` | `false` | applied to window in `setup` and via `set_always_on_top` |
| `compact` | `bool` | `false` | frontend calls `set_compact_mode(true)` on startup when true |
| `compactWidth` | `f64` | `400.0` | clamped 360..720; non-finite → 400. Mini-player width in logical pixels; updated by `set_compact_mode` and by the frontend on `window.onResized` while compact |
| `autoRefresh` | `bool` | `true` | — | Library watcher (`library_watch.rs`) polls only when true and `musicFolder` is set; toggled from the settings popover |

Autostart is **not** stored in `AppConfig`: the registry entry managed by `tauri-plugin-autostart` is the source of truth (`get_autostart` / `set_autostart`, tray check item, settings switch all query it).

Notes:

- Serde uses `#[serde(default, rename_all = "camelCase")]`: unknown fields are ignored and missing fields fall back to `AppConfig::default()`.
- A malformed JSON file is ignored (logged to stderr) and defaults are used; it is overwritten on the next save.
- Any new field must be added in **four** places: `AppConfig` struct + `Default` (+ `sanitized` if constrained), `DEFAULT_CONFIG` in `src/js/main.js`, normalisation in `init()`, and this table.
- Backend mutations `state.update(|cfg| ...)` (folder selection, compact, always-on-top) persist immediately; the frontend's debounced `save_config` sends the full config object, so the frontend copy is the source of truth for everything else. `set_compact_mode` / `set_always_on_top` return the updated config; the frontend adopts `compactWidth` from the `set_compact_mode` response (both entering and leaving compact).

---

## 5. Safe changes

### 5.1 Web Audio chain (`src/js/engine.js` + `src/js/main.js`)

Current graph (must remain in this order):

```text
MediaElementSource
  → BiquadFilter 60 Hz   (type "lowshelf", gain = band 0)
  → BiquadFilter 230 Hz  (type "peaking", Q = 1, gain = band 1)
  → BiquadFilter 910 Hz  (type "peaking", Q = 1, gain = band 2)
  → BiquadFilter 3600 Hz (type "peaking", Q = 1, gain = band 3)
  → BiquadFilter 14000 Hz(type "highshelf", gain = band 4)
  → AnalyserNode (fftSize 256, smoothingTimeConstant 0.8)
  → GainNode (volume / mute)
  → ctx.destination
```

Invariants when modifying:

1. **One source per media element.** `ctx.createMediaElementSource(audio)` may be called only once per `<audio>` element and the element must have `crossorigin="anonymous"` (set in `index.html`). `AudioEngine.ensureGraph()` is idempotent via `if (this.ctx) return;` — keep it that way; never construct a second `AudioContext` or source for the same element.
2. **Create lazily from a user gesture.** `engine.resume()` is called from `play()` (click/keypress). It builds the graph if needed and resumes a suspended context. Do not create the `AudioContext` at module load.
3. **Gain lives on the `GainNode` once the graph exists.** `audio.volume` must stay `1` after `ensureGraph()`; volume/mute are applied with `gain.gain.setTargetAtTime(target, now, 0.018)` after `cancelScheduledValues(now)`. Before the graph exists (or if creation failed) `applyGain()` falls back to `audio.volume = target`. Keep both paths working.
4. **Do not insert nodes after the `AnalyserNode` before the `GainNode` in a way that bypasses volume**, and always connect the chain to `ctx.destination`; every node must stay referenced on the engine instance (avoid garbage collection of nodes).
5. **EQ band values are clamped to −12..+12 dB** both in `engine.setBand` and in the UI/config. `EQ_BANDS` (frequencies, types, Q, labels) and `EQ_PRESETS` are the single source of truth shared by `engine.js`, `equalizer.js`, and `main.js`; preset order is `Flat`, `Bass Boost`, `Vocal`, `Electronic`, `Rock`. Adding a band requires updating `EQ_BANDS`, `EQ_PRESETS` (all 5 presets), `EQ_BANDS` count in `config.rs` (still 5 by default), and the EQ panel layout.
6. **`ensureGraph()` failure is non-fatal:** on exception it closes the context, resets fields to `null`, and rethrows; `resume()` catches and returns `false`. `play()` still calls `audio.play()`, so playback works through the plain element. Preserve this fallback.
7. **Analyser data:** `getFrequencyData()` fills a reused `Uint8Array` (`freqData`) via `getByteFrequencyData`; the visualizer only reads it inside its rAF loop.
8. **Visualizer throttling:** `Visualizer.shouldAnimate()` requires `playing && visible && !document.hidden && document.hasFocus()`. The `requestAnimationFrame` loop must be cancelled (`cancelAnimationFrame`) whenever any condition becomes false (blur, visibilitychange, pause, compact mode via ResizeObserver). Do not run an always-on rAF loop.

### 5.2 Asset protocol / file access (`tauri.conf.json`, `commands.rs`, `scanner.rs`)

1. `app.security.assetProtocol.enable = true` and the `tauri` crate feature `protocol-asset` must both be present; `security.csp` is `null` (no CSP is enforced).
2. Static scope in `tauri.conf.json` covers `$AUDIO/**`, `$MUSIC/**`, `$HOME/**`, `$DESKTOP/**`, `$DOCUMENT/**`, `$DOWNLOAD/**`. Runtime access to any other folder is granted **only** through `app.asset_protocol_scope().allow_directory(&folder, true)` inside `scan_folder`, `select_music_folder` and `open_target` — called before scanning/returning. Any new command that exposes file paths to the frontend must do the same.
3. Frontend URL conversion is exclusively `api.convertFileSrc(track.path)` → `window.__TAURI__.core.convertFileSrc`. Never build `asset://` / `http://asset.localhost` URLs by hand. Tauri's asset protocol responds with `Access-Control-Allow-Origin: <window origin>` and supports Range requests, which is what makes `<audio crossorigin="anonymous">` + Web Audio + seeking work.
4. Do not widen the static scope to `**` or `$ROOT/**`; keep folder grants scoped to the user-selected directory (recursive = `true`).
5. `scan_folder` accepts an arbitrary path from the frontend (needed to restore the saved folder on startup and to refresh). It validates `folder.is_dir()`, grants asset scope, and runs `scanner::scan_folder` in `spawn_blocking`. Keep blocking FS/tag parsing off the async runtime threads.
6. Scanner limits: only the five extensions in `scanner.rs`; cover data larger than 4 MB is skipped (embedded and local `cover.*` alike); local folder covers are looked up before Deezer enrichment and their MIME is sniffed from magic bytes (`image_mime`); files that fail `Probe::open(path)?.guess_file_type()?.read()` are counted in `skipped` (they are not fatal). Do not switch back to `lofty::read_from_path` — it trusts the extension and rejects MP4/M4A files named `.mp3`. Real tags always win over file-name heuristics; the heuristics in `scanner.rs` (`strip_youtube_markers`, `clean_file_stem`, `parse_file_stem`, `split_script_artist`) only fill missing fields, and `known_artists` is collected from tracks whose artist came from a tag. Keep the unit tests in that file green when changing them. If neither tags nor the file name give an artist, `read_track` falls back to the file stem / `"Неизвестный исполнитель"`.
7. `open_target` accepts a folder or a supported audio file, canonicalises it (stripping the Windows `\\?\` prefix via `normalize_path`), scans the folder or the file's parent, updates `musicFolder`, and returns `targetTrackId` for files. `extract_target_arg` ignores flags (so `--minimized` is not treated as a path).
8. `library_watch` only *reads* the music folder (WalkDir + `metadata`); it never writes there. It polls every 2.5 s and emits `library-changed` only when the audio-file signature changes; keep it cheap and side-effect free.

---

## 6. Conventions

- **Rust:** `cargo fmt` style, `cargo clippy` friendly; command errors are user-facing Russian strings (`Result<T, String>`); keep modules single-purpose; use `Mutex::lock().unwrap_or_else(|p| p.into_inner())` for poisoned locks (already the pattern in `config.rs`).
- **JS:** ES modules with named exports, no default exports, double quotes, semicolons, 2-space indent, JSDoc-style comments on exported functions; no external dependencies; no `innerHTML` with unescaped user/tag data (`escapeHtml` from `utils.js`).
- **CSS:** design tokens are CSS custom properties in `base.css` (`--bg`, `--bg-card`, `--accent`, `--accent-soft`, `--accent-glow`, `--accent-contrast`, `--logo-filter`, `--titlebar-h`, `--player-h`, …). Accent themes are `html[data-accent="emerald|violet|amber|ice"]`; each theme defines the accent colours and `--logo-filter` (hue-rotate applied to `.titlebar__logo`). Keep accent usage minimal and neutral-surface based: the accent is for interactive/active elements (play button, slider fills, visualizer, active tab/row title, active icons, focus ring, EQ) plus the 2px bar on `.track.is-playing`; do not tint large surfaces (app background, titlebar, list, player bar, rows) with the accent. Compact mode is scoped under `body.is-compact`. Visualizer colors are mirrored in `ACCENTS` in `visualizer.js` and inline `--dot` values in `index.html`. The player bar is a strict three-column grid `minmax(180px, 1fr) minmax(260px, 1.6fr) auto` with `gap: 20px`; `.player__side` is `flex-end` with `gap: 12px`, the visualizer canvas is a fixed 84×28px and is hidden only below 720px (and in compact mode) so it never overlaps the duration timer, and `.player__title` / `.player__artist` ellipsize inside the shrinkable left column.
- **Titlebar layout:** left side has `.titlebar__brand` (logo + name, `data-tauri-drag-region`) followed by `.titlebar__tools` (pills `btnCompact` «Мини», `btnPin` «Поверх», `btnSettings` «Настройки»), separated from the brand by a thin left border. `.titlebar__drag` (flex spacer, `data-tauri-drag-region`) fills the middle. Right side `.titlebar__actions` contains strictly the three standard Windows 11 caption buttons: `btnMinimize` (hides to tray via `hide_to_tray`), `btnMaximize`, `btnClose` (flushes config then `quit_app`) — 46px wide, full titlebar height, no radius; close hover is `#e81123`. Pills are outside the drag region so clicks always reach them. In compact mode the compact pill («Развернуть») and the icon-only pin pill remain in tools, Maximize and `btnSettings` are hidden, Minimize/Close stay. Fullscreen is keyboard-only (`F11`) to avoid duplicating the standard Maximize button.
- **Window resizing:** the undecorated window uses eight fixed `.resize-handle` divs (8px side/bottom edges, 6px top edge, 10px corners) that call `startResizeDragging(dataset.resize)` on `pointerdown`; handles are hidden in fullscreen and maximized states. In compact mode all handles are hidden except the left/right edges (`--w`/`--e`, 6px wide, from below the titlebar to the bottom), because the mini player's height is locked by `set_min_size`/`set_max_size` and only width is draggable. The normal-window minimum size is **820×540** (`tauri.conf.json` + `MIN_WINDOW_SIZE` in `commands.rs`).
- **Never commit:** `src-tauri/target/`, `node_modules/`, `src-tauri/gen/schemas/`, media files (`*.mp3`, `*.flac`, `*.ogg`, `*.m4a`, `*.wav`, `sample-music/`), logs, `.vscode/`, `.idea/` (see `.gitignore`).
- **Docs:** `README.md` and `TROUBLESHOOTING.md` are in Russian (user-facing), `AGENTS.md` is in English (maintainer-facing). Keep them in sync with behaviour changes. The project is licensed under MIT (`LICENSE`).
- **Before claiming a change is done:** run `cargo check --manifest-path src-tauri/Cargo.toml`, syntax-check changed JS modules, and for user-visible changes run `cargo tauri build --no-bundle` and launch `src-tauri/target/release/miscplayer.exe`.
