//! System tray icon and its context menu.
//!
//! Left click on the tray icon (and the "Показать плеер" menu item) shows,
//! unminimizes and focuses the main window. Hovering the icon while the main
//! window is hidden in the tray and music is playing pops up the mini player
//! (see `tray_popup`). The context menu can play/pause, switch tracks, toggle
//! autostart-to-tray, show the window and quit the app.

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;

use crate::tray_popup;

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);

    let play_pause = MenuItem::with_id(app, "toggle", "Play / Pause", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Следующий трек", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "prev", "Предыдущий трек", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Автозапуск в трей",
        true,
        autostart_enabled,
        None::<&str>,
    )?;
    let show = MenuItem::with_id(app, "show", "Показать плеер", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &play_pause,
            &prev,
            &next,
            &PredefinedMenuItem::separator(app)?,
            &autostart,
            &PredefinedMenuItem::separator(app)?,
            &show,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    let autostart_item = autostart.clone();
    let mut builder = TrayIconBuilder::with_id("miscplayer-tray")
        .tooltip("MiscPlayer")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "toggle" => {
                let _ = app.emit("player-action", "toggle");
            }
            "next" => {
                let _ = app.emit("player-action", "next");
            }
            "prev" => {
                let _ = app.emit("player-action", "prev");
            }
            "autostart" => {
                let manager = app.autolaunch();
                let next = !manager.is_enabled().unwrap_or(false);
                let result = if next {
                    manager.enable()
                } else {
                    manager.disable()
                };
                match result {
                    Ok(()) => {
                        let actual = manager.is_enabled().unwrap_or(next);
                        let _ = autostart_item.set_checked(actual);
                        let _ = app.emit("autostart-changed", actual);
                    }
                    Err(err) => eprintln!("[tray] autostart toggle failed: {err}"),
                }
            }
            "show" => show_window(app),
            "quit" => {
                // The frontend flushes its config and then calls `quit_app`.
                let _ = app.emit("player-action", "quit");
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            let app = tray.app_handle();
            match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
                | TrayIconEvent::DoubleClick { .. } => {
                    show_window(app);
                }
                TrayIconEvent::Click {
                    button: MouseButton::Right,
                    ..
                } => {
                    // The context menu is about to open: hide the hover popup.
                    tray_popup::hide(app);
                }
                TrayIconEvent::Enter { rect, .. } | TrayIconEvent::Move { rect, .. } => {
                    tray_popup::on_tray_hover(app, &rect);
                }
                TrayIconEvent::Leave { .. } => {
                    tray_popup::on_tray_leave(app);
                }
                _ => {}
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

pub(crate) fn show_window(app: &AppHandle) {
    tray_popup::hide(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
