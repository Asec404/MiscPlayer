//! Global media-key shortcuts (Play/Pause, Next, Previous).
//!
//! Media keys are registered through `tauri-plugin-global-shortcut`; every key
//! press is forwarded to the frontend as a `"player-action"` event with the
//! payload `"toggle" | "next" | "prev"`.

use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};

/// Build the global-shortcut plugin with a handler that publishes actions.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            // Fire once per key press; release events are ignored.
            if event.state != ShortcutState::Pressed {
                return;
            }
            let action = if shortcut.matches(
                tauri_plugin_global_shortcut::Modifiers::empty(),
                Code::MediaPlayPause,
            ) {
                "toggle"
            } else if shortcut.matches(
                tauri_plugin_global_shortcut::Modifiers::empty(),
                Code::MediaTrackNext,
            ) {
                "next"
            } else if shortcut.matches(
                tauri_plugin_global_shortcut::Modifiers::empty(),
                Code::MediaTrackPrevious,
            ) {
                "prev"
            } else {
                return;
            };
            let _ = app.emit("player-action", action);
        })
        .build()
}

/// Register the three media keys. A failure to register one key (for example
/// when another player already owns it) is logged but never fatal.
pub fn register(app: &AppHandle) {
    let shortcuts = [
        Shortcut::new(None, Code::MediaPlayPause),
        Shortcut::new(None, Code::MediaTrackNext),
        Shortcut::new(None, Code::MediaTrackPrevious),
    ];
    for shortcut in shortcuts {
        if let Err(err) = app.global_shortcut().register(shortcut) {
            eprintln!("[shortcuts] could not register {shortcut:?}: {err}");
        }
    }
}
