//! Hover mini-player shown above the system tray icon.
//!
//! When the main window is hidden in the tray and music is playing, hovering
//! the tray icon pops up a small frameless window with the current track,
//! transport controls, a seek bar and a volume slider. The popup is a normal
//! Tauri webview (`tray.html`) that stays hidden until the backend positions
//! and shows it. It is created with `focused(false)` so showing it never steals
//! focus from the window the user is working in.
//!
//! The main window owns the playback state and pushes snapshots through
//! `update_tray_state`; the popup reads them via `get_tray_state` and the
//! `tray-state` / `tray-cover` events and sends actions back through
//! `tray_popup_action`, `tray_popup_seek` and `tray_popup_set_volume`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Rect, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

/// Label of the popup window (must match `capabilities/tray-popup.json`).
pub const POPUP_LABEL: &str = "tray-popup";
/// Popup width in logical pixels.
const POPUP_WIDTH: f64 = 344.0;
/// Popup height in logical pixels.
const POPUP_HEIGHT: f64 = 148.0;
/// Grace period before the popup hides after the cursor left it.
const HIDE_GRACE: Duration = Duration::from_millis(380);
/// Faster hide once playback is paused/stopped and the cursor is elsewhere.
const PAUSED_HIDE_GRACE: Duration = Duration::from_millis(140);
/// Hover-intent delay: the cursor must rest on the tray icon this long before
/// the popup appears, so simply passing over the icon does not open it.
const HOVER_DELAY: Duration = Duration::from_millis(400);
/// Cursor polling interval while the popup is visible.
const WATCH_INTERVAL: Duration = Duration::from_millis(40);
/// Polling interval while the popup is hidden (also drives the hover delay).
const IDLE_INTERVAL: Duration = Duration::from_millis(50);
/// Default tray tooltip (matches the tooltip set by `tray::create`).
const DEFAULT_TOOLTIP: &str = "MiscPlayer";

fn default_accent() -> String {
    "emerald".to_string()
}

fn default_volume() -> f32 {
    0.8
}

/// Full playback snapshot mirrored for the popup (including the cover).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TrayState {
    pub track_id: String,
    pub has_track: bool,
    pub title: String,
    pub artist: String,
    pub cover: Option<String>,
    pub duration: f64,
    pub position: f64,
    pub is_playing: bool,
    pub volume: f32,
    pub muted: bool,
    pub accent: String,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            track_id: String::new(),
            has_track: false,
            title: String::new(),
            artist: String::new(),
            cover: None,
            duration: 0.0,
            position: 0.0,
            is_playing: false,
            volume: default_volume(),
            muted: false,
            accent: default_accent(),
        }
    }
}

/// Lightweight snapshot sent to the popup on every change (no cover data URI,
/// which can be several megabytes of base64).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayStateLite {
    track_id: String,
    has_track: bool,
    title: String,
    artist: String,
    duration: f64,
    position: f64,
    is_playing: bool,
    volume: f32,
    muted: bool,
    accent: String,
}

impl From<&TrayState> for TrayStateLite {
    fn from(state: &TrayState) -> Self {
        Self {
            track_id: state.track_id.clone(),
            has_track: state.has_track,
            title: state.title.clone(),
            artist: state.artist.clone(),
            duration: state.duration,
            position: state.position,
            is_playing: state.is_playing,
            volume: state.volume,
            muted: state.muted,
            accent: state.accent.clone(),
        }
    }
}

/// Payload of the `tray-cover` event (sent only when the cover changes).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayCover {
    track_id: String,
    cover: Option<String>,
}

/// Snapshot pushed by the main window through `update_tray_state`.
///
/// `cover` is only sent when `cover_changed` is true (new track or edited
/// cover); otherwise the backend keeps the cached cover.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TrayStateUpdate {
    pub track_id: String,
    pub has_track: bool,
    pub title: String,
    pub artist: String,
    pub cover: Option<String>,
    pub cover_changed: bool,
    pub duration: f64,
    pub position: f64,
    pub is_playing: bool,
    pub volume: f32,
    pub muted: bool,
    pub accent: String,
}

impl Default for TrayStateUpdate {
    fn default() -> Self {
        let state = TrayState::default();
        Self {
            track_id: state.track_id,
            has_track: state.has_track,
            title: state.title,
            artist: state.artist,
            cover: None,
            cover_changed: false,
            duration: state.duration,
            position: state.position,
            is_playing: state.is_playing,
            volume: state.volume,
            muted: state.muted,
            accent: state.accent,
        }
    }
}

/// Rectangle in physical pixels.
#[derive(Debug, Clone, Copy)]
struct RectBox {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl RectBox {
    fn from_tray_rect(rect: &Rect) -> Self {
        let position = rect.position.to_physical::<f64>(1.0);
        let size = rect.size.to_physical::<f64>(1.0);
        Self {
            left: position.x,
            top: position.y,
            right: position.x + size.width,
            bottom: position.y + size.height,
        }
    }

    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.left && x <= self.right && y >= self.top && y <= self.bottom
    }

    fn padded(self, pad: f64) -> Self {
        Self {
            left: self.left - pad,
            top: self.top - pad,
            right: self.right + pad,
            bottom: self.bottom + pad,
        }
    }
}

struct PopupInner {
    state: TrayState,
    /// Last known tray icon rectangle (physical pixels).
    tray_rect: Option<RectBox>,
    /// Rectangle the popup was last placed at (physical pixels).
    popup_rect: Option<RectBox>,
    /// When the cursor was last seen outside both the popup and the tray icon.
    outside_since: Option<Instant>,
    /// When the cursor started resting on the tray icon (hover-intent delay).
    hover_since: Option<Instant>,
    /// Tray tooltip text to restore after the popup hides.
    tooltip: Option<String>,
}

/// Managed state of the tray hover popup.
pub struct TrayPopup {
    inner: Mutex<PopupInner>,
    visible: AtomicBool,
    /// True while the user drags a slider inside the popup; the popup must not
    /// hide even if the captured pointer wanders outside the popup rectangle.
    holding: AtomicBool,
    /// Serialises show transitions.
    transition: Mutex<()>,
}

impl TrayPopup {
    /// Remember the latest tray tooltip so it can be restored after hovering.
    pub fn set_tooltip_text(&self, tooltip: Option<String>) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .tooltip = tooltip;
    }
}

/// Create the hidden popup window. Called once during `setup`.
///
/// A failure to create the popup window is not fatal: the state is still
/// managed so the commands keep working, and the popup simply never shows.
pub fn create(app: &AppHandle) -> TrayPopup {
    let built = WebviewWindowBuilder::new(app, POPUP_LABEL, WebviewUrl::App("tray.html".into()))
        .title("MiscPlayer")
        .inner_size(POPUP_WIDTH, POPUP_HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .decorations(false)
        .shadow(true)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .build();

    match built {
        Ok(popup) => {
            // The popup is a tool window: Alt+F4 / WM_CLOSE must hide it, never destroy it.
            let close_handle = app.clone();
            popup.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide(&close_handle);
                }
            });
        }
        Err(err) => {
            eprintln!("[tray-popup] failed to create popup window: {err}");
        }
    }

    TrayPopup {
        inner: Mutex::new(PopupInner {
            state: TrayState::default(),
            tray_rect: None,
            popup_rect: None,
            outside_since: None,
            hover_since: None,
            tooltip: Some(DEFAULT_TOOLTIP.to_string()),
        }),
        visible: AtomicBool::new(false),
        holding: AtomicBool::new(false),
        transition: Mutex::new(()),
    }
}

/// Spawn the background cursor watcher: while the popup is visible it hides it
/// once the pointer leaves it (and the tray icon); while it is hidden it shows
/// the popup once the pointer has rested on the tray icon for `HOVER_DELAY`.
pub fn spawn_watcher(app: AppHandle) {
    let _ = std::thread::Builder::new()
        .name("tray-popup-watch".into())
        .spawn(move || loop {
            let Some(popup_state) = app.try_state::<TrayPopup>() else {
                std::thread::sleep(IDLE_INTERVAL);
                continue;
            };
            if popup_state.visible.load(Ordering::SeqCst) {
                if should_hide(&app, &popup_state) {
                    hide(&app);
                }
                std::thread::sleep(WATCH_INTERVAL);
            } else {
                maybe_show(&app, &popup_state);
                std::thread::sleep(IDLE_INTERVAL);
            }
        });
}

/// Handle the cursor entering / moving over the tray icon.
///
/// Only records the hover start here; the watcher shows the popup once the
/// cursor has stayed on the icon for `HOVER_DELAY`.
pub fn on_tray_hover(app: &AppHandle, rect: &Rect) {
    let Some(popup_state) = app.try_state::<TrayPopup>() else {
        return;
    };
    let boxed = RectBox::from_tray_rect(rect);
    let visible = popup_state.visible.load(Ordering::SeqCst);
    let mut inner = popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    inner.tray_rect = Some(boxed);
    if visible {
        inner.outside_since = None;
    } else if inner.hover_since.is_none() {
        inner.hover_since = Some(Instant::now());
    }
}

/// Handle the cursor leaving the tray icon: cancel a pending show and start
/// the hide grace period when the popup is visible.
pub fn on_tray_leave(app: &AppHandle) {
    let Some(popup_state) = app.try_state::<TrayPopup>() else {
        return;
    };
    let mut inner = popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    inner.hover_since = None;
    if !popup_state.visible.load(Ordering::SeqCst) {
        return;
    }
    if inner.outside_since.is_none() {
        inner.outside_since = Some(Instant::now());
    }
}

/// Show the popup once the cursor has rested on the tray icon for `HOVER_DELAY`
/// while the main window is hidden and music is playing.
fn maybe_show(app: &AppHandle, popup_state: &TrayPopup) {
    let cursor = app.cursor_position().ok();
    let ready = {
        let mut inner = popup_state
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let playing = inner.state.is_playing && inner.state.has_track;
        let over_tray = match (cursor, inner.tray_rect) {
            (Some(cursor), Some(rect)) => rect.padded(2.0).contains(cursor.x, cursor.y),
            _ => false,
        };
        if !playing || !over_tray {
            inner.hover_since = None;
            false
        } else {
            inner
                .hover_since
                .map(|since| since.elapsed() >= HOVER_DELAY)
                .unwrap_or(false)
        }
    };
    if ready && !main_window_visible(app) {
        show(app);
    }
}

/// Hide the popup (no-op when it is already hidden).
pub fn hide(app: &AppHandle) {
    let Some(popup_state) = app.try_state::<TrayPopup>() else {
        return;
    };
    if !popup_state.visible.swap(false, Ordering::SeqCst) {
        return;
    }
    popup_state.holding.store(false, Ordering::SeqCst);
    popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .hover_since = None;
    if let Some(window) = app.get_webview_window(POPUP_LABEL) {
        let _ = window.hide();
    }
    restore_tooltip(app, &popup_state);
}

/// Show the popup next to the tray icon (does not activate it).
fn show(app: &AppHandle) {
    let Some(popup_state) = app.try_state::<TrayPopup>() else {
        return;
    };
    let _guard = popup_state
        .transition
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if popup_state.visible.load(Ordering::SeqCst) {
        return;
    }
    let Some(window) = app.get_webview_window(POPUP_LABEL) else {
        return;
    };
    let tray_rect = popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .tray_rect;
    clear_tooltip(app);
    let popup_rect = position_popup(app, &window, tray_rect);
    let _ = window.set_always_on_top(true);
    if window.show().is_err() {
        return;
    }
    {
        let mut inner = popup_state
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.outside_since = None;
        inner.hover_since = None;
        if popup_rect.is_some() {
            inner.popup_rect = popup_rect;
        }
    }
    popup_state.visible.store(true, Ordering::SeqCst);
    // Ask the popup to pull the full snapshot (including the cover).
    let _ = app.emit_to(POPUP_LABEL, "tray-popup-shown", ());
}

/// Place the popup directly above the tray icon, clamped to the work area of
/// the monitor the icon (or the cursor) is on. Returns the physical rectangle
/// the popup was moved to.
fn position_popup(
    app: &AppHandle,
    window: &WebviewWindow,
    tray_rect: Option<RectBox>,
) -> Option<RectBox> {
    let cursor = app.cursor_position().ok();
    let anchor = tray_rect
        .map(|rect| {
            (
                (rect.left + rect.right) / 2.0,
                (rect.top + rect.bottom) / 2.0,
            )
        })
        .or_else(|| cursor.map(|position| (position.x, position.y)));
    let monitor = anchor
        .and_then(|(x, y)| window.monitor_from_point(x, y).ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let monitor = monitor?;
    let scale = monitor.scale_factor().max(0.1);
    let _ = window.set_size(LogicalSize::new(POPUP_WIDTH, POPUP_HEIGHT));

    let work = monitor.work_area();
    let width = (POPUP_WIDTH * scale).round().max(1.0) as i32;
    let height = (POPUP_HEIGHT * scale).round().max(1.0) as i32;
    let left = work.position.x;
    let top = work.position.y;
    let right = left.saturating_add(work.size.width as i32);
    let bottom = top.saturating_add(work.size.height as i32);
    let margin = (10.0 * scale).round() as i32;
    let gap = (8.0 * scale).round() as i32;

    let min_x = left + margin;
    let max_x = (right - width - margin).max(min_x);
    let x = match tray_rect {
        Some(rect) => {
            let icon_right = rect.right.round() as i32;
            (icon_right - width + (16.0 * scale).round() as i32).clamp(min_x, max_x)
        }
        None => max_x,
    };

    // When the taskbar is at the bottom the icon sits below the work area, so
    // the popup rests right above the taskbar; otherwise it floats above the icon.
    let anchor_top = tray_rect
        .map(|rect| rect.top.round() as i32)
        .unwrap_or(bottom)
        .min(bottom);
    let min_y = top + margin;
    let max_y = (bottom - height - margin).max(min_y);
    let y = (anchor_top - height - gap).clamp(min_y, max_y);

    let _ = window.set_position(PhysicalPosition::new(x, y));
    Some(RectBox {
        left: x as f64,
        top: y as f64,
        right: (x + width) as f64,
        bottom: (y + height) as f64,
    })
}

fn clear_tooltip(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id("miscplayer-tray") {
        let _ = tray.set_tooltip(None::<&str>);
    }
}

fn restore_tooltip(app: &AppHandle, popup_state: &TrayPopup) {
    let Some(tray) = app.tray_by_id("miscplayer-tray") else {
        return;
    };
    let tooltip = popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .tooltip
        .clone();
    let _ = tray.set_tooltip(tooltip.as_deref());
}

/// Update the tray tooltip while keeping the popup's copy in sync. While the
/// popup is visible the native tooltip stays suppressed so it cannot overlap
/// the mini player.
pub fn update_tooltip(app: &AppHandle, tooltip: String) {
    let visible = app
        .try_state::<TrayPopup>()
        .map(|state| {
            state.set_tooltip_text(Some(tooltip.clone()));
            state.visible.load(Ordering::SeqCst)
        })
        .unwrap_or(false);
    let Some(tray) = app.tray_by_id("miscplayer-tray") else {
        return;
    };
    if visible {
        let _ = tray.set_tooltip(None::<&str>);
    } else {
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

fn main_window_visible(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
}

/// Decide whether the visible popup should be hidden right now.
fn should_hide(app: &AppHandle, popup_state: &TrayPopup) -> bool {
    let main_visible = main_window_visible(app);
    let cursor = app.cursor_position().ok();

    let mut inner = popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let popup_rect = inner.popup_rect;
    if main_visible || !inner.state.has_track {
        return true;
    }
    if popup_state.holding.load(Ordering::SeqCst) {
        // A slider drag is in progress: keep the popup open and do not count
        // time spent outside its rectangle.
        inner.outside_since = None;
        return false;
    }
    let inside = match (cursor, popup_rect) {
        (Some(cursor), Some(popup)) => {
            popup.contains(cursor.x, cursor.y)
                || inner
                    .tray_rect
                    .map(|rect| rect.padded(2.0).contains(cursor.x, cursor.y))
                    .unwrap_or(false)
        }
        _ => false,
    };
    if inside {
        inner.outside_since = None;
    } else if inner.outside_since.is_none() {
        inner.outside_since = Some(Instant::now());
    }
    let outside_for = inner
        .outside_since
        .map(|since| since.elapsed())
        .unwrap_or_default();
    let playing = inner.state.is_playing && inner.state.has_track;

    if outside_for >= HIDE_GRACE {
        return true;
    }
    if !playing && outside_for >= PAUSED_HIDE_GRACE {
        return true;
    }
    false
}

// --------------------------------------------------------------------------
// Commands called by the main window and the popup
// --------------------------------------------------------------------------

/// Latest full snapshot (including the cover) for the popup.
#[tauri::command]
pub fn get_tray_state(popup_state: State<'_, TrayPopup>) -> TrayState {
    popup_state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .state
        .clone()
}

/// Update the snapshot pushed by the main window and forward it to the popup
/// when the popup is visible.
#[tauri::command]
pub fn update_tray_state(
    app: AppHandle,
    popup_state: State<'_, TrayPopup>,
    state: TrayStateUpdate,
) -> Result<(), String> {
    let (lite, cover_event) = {
        let mut inner = popup_state
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let track_changed = state.track_id != inner.state.track_id;
        let cover_event = if state.cover_changed || track_changed {
            if state.cover_changed {
                inner.state.cover = state.cover;
            }
            Some(TrayCover {
                track_id: state.track_id.clone(),
                cover: inner.state.cover.clone(),
            })
        } else {
            None
        };
        inner.state.track_id = state.track_id;
        inner.state.has_track = state.has_track;
        inner.state.title = state.title;
        inner.state.artist = state.artist;
        inner.state.duration = if state.duration.is_finite() && state.duration > 0.0 {
            state.duration
        } else {
            0.0
        };
        inner.state.position = if state.position.is_finite() {
            state.position.max(0.0)
        } else {
            0.0
        };
        if inner.state.duration > 0.0 {
            inner.state.position = inner.state.position.min(inner.state.duration);
        }
        inner.state.is_playing = state.is_playing;
        inner.state.volume = if state.volume.is_finite() {
            state.volume.clamp(0.0, 1.0)
        } else {
            0.8
        };
        inner.state.muted = state.muted;
        inner.state.accent = if matches!(
            state.accent.as_str(),
            "emerald" | "violet" | "amber" | "ice"
        ) {
            state.accent
        } else {
            "emerald".to_string()
        };
        (TrayStateLite::from(&inner.state), cover_event)
    };

    let _ = app.emit_to(POPUP_LABEL, "tray-state", &lite);
    if let Some(cover) = cover_event {
        let _ = app.emit_to(POPUP_LABEL, "tray-cover", &cover);
    }
    Ok(())
}

/// Keep the popup visible while a slider drag is in progress (`held == true`),
/// even if the captured pointer moves outside the popup rectangle.
#[tauri::command]
pub fn tray_popup_set_hold(popup_state: State<'_, TrayPopup>, held: bool) -> Result<(), String> {
    popup_state.holding.store(held, Ordering::SeqCst);
    Ok(())
}

/// Forward a popup button press: `"toggle" | "next" | "prev" | "mute"` go to
/// the main window as `player-action`; `"show"` opens the player.
#[tauri::command]
pub fn tray_popup_action(app: AppHandle, action: String) -> Result<(), String> {
    match action.as_str() {
        "toggle" | "next" | "prev" | "mute" => {
            let _ = app.emit("player-action", action);
        }
        "show" => crate::tray::show_window(&app),
        _ => {}
    }
    Ok(())
}

/// Seek to `position` (seconds) from the popup via the existing `media-seek` path.
#[tauri::command]
pub fn tray_popup_seek(app: AppHandle, position: f64) -> Result<(), String> {
    if !position.is_finite() {
        return Err("Некорректная позиция воспроизведения".to_string());
    }
    let _ = app.emit("media-seek", position.max(0.0));
    Ok(())
}

/// Change the output volume (0.0..=1.0) from the popup.
#[tauri::command]
pub fn tray_popup_set_volume(app: AppHandle, volume: f32) -> Result<(), String> {
    if !volume.is_finite() {
        return Err("Некорректная громкость".to_string());
    }
    let _ = app.emit("tray-volume", volume.clamp(0.0, 1.0));
    Ok(())
}
