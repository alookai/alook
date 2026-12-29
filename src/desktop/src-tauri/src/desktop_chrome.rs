use serde::{Deserialize, Serialize};
#[cfg(desktop)]
use std::sync::Mutex;
#[cfg(desktop)]
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};

use crate::current_listener::CurrentListener;
#[cfg(desktop)]
use crate::native_command_guard::guard;

#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub const CLOSE_TAB_MENU_ID: &str = "desktop-close-tab";
#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub const CLOSE_WINDOW_MENU_ID: &str = "desktop-close-window";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopChromeMode {
    IntegratedLeftControls,
    IntegratedRightControls,
    NativeFrameStrip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DesktopMaximizeButtonState {
    #[default]
    Idle,
    Hover,
    Pressed,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ClientRect {
    pub fn validated(self) -> Option<Self> {
        if self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
        {
            Some(self)
        } else {
            None
        }
    }
}

#[cfg_attr(not(any(target_os = "macos", target_os = "linux", test)), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DesktopTabCloseEvent {
    CloseActiveTab,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopTabCloseListenResult {
    pub registration_id: u64,
}

struct TabCloseCore<T> {
    listeners: CurrentListener<T>,
}

impl<T> Default for TabCloseCore<T> {
    fn default() -> Self {
        Self {
            listeners: CurrentListener::default(),
        }
    }
}

impl<T> TabCloseCore<T> {
    fn listen(&mut self, channel: T) -> DesktopTabCloseListenResult {
        DesktopTabCloseListenResult {
            registration_id: self.listeners.install(channel),
        }
    }

    fn unlisten(&mut self, registration_id: u64) {
        self.listeners.remove(registration_id);
    }

    fn retire(&mut self) {
        self.listeners.retire();
    }

    #[cfg(any(target_os = "macos", target_os = "linux", test))]
    fn dispatch_close_tab(&mut self, send: impl FnOnce(&T, DesktopTabCloseEvent) -> bool) -> bool {
        let mut delivered = false;
        self.listeners.notify(|channel| {
            let ok = send(channel, DesktopTabCloseEvent::CloseActiveTab);
            delivered = ok;
            ok
        });
        delivered
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn is_close_window_predefined_label(text: &str) -> bool {
    let normalized = text.replace('&', "");
    matches!(normalized.trim(), "Close Window" | "Close")
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn close_menu_accelerators(target_os: &str) -> (&'static str, &'static str) {
    if target_os == "macos" {
        ("Cmd+W", "Cmd+Shift+W")
    } else {
        ("Ctrl+W", "Ctrl+Shift+W")
    }
}

#[cfg(desktop)]
#[derive(Default)]
pub struct DesktopChromeState {
    tab_close: Mutex<TabCloseCore<Channel<DesktopTabCloseEvent>>>,
}

#[cfg(desktop)]
pub fn retire_page_state(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopChromeState>() {
        if let Ok(mut core) = state.tab_close.lock() {
            core.retire();
        }
    }
    #[cfg(windows)]
    crate::windows_chrome::clear_maximize_rect(app);
}

#[cfg(desktop)]
#[tauri::command]
pub fn desktop_tab_close_listen(
    window: WebviewWindow,
    channel: Channel<DesktopTabCloseEvent>,
) -> Result<DesktopTabCloseListenResult, &'static str> {
    guard(&window)?;
    let state = window
        .app_handle()
        .try_state::<DesktopChromeState>()
        .ok_or("desktop_chrome_unavailable")?;
    let mut core = state
        .tab_close
        .lock()
        .map_err(|_| "desktop_chrome_unavailable")?;
    Ok(core.listen(channel))
}

#[cfg(desktop)]
#[tauri::command]
pub fn desktop_tab_close_unlisten(
    window: WebviewWindow,
    registration_id: u64,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = window
        .app_handle()
        .try_state::<DesktopChromeState>()
        .ok_or("desktop_chrome_unavailable")?;
    let mut core = state
        .tab_close
        .lock()
        .map_err(|_| "desktop_chrome_unavailable")?;
    core.unlisten(registration_id);
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
pub fn desktop_window_set_maximize_rect(
    window: WebviewWindow,
    rect: Option<ClientRect>,
) -> Result<(), &'static str> {
    guard(&window)?;
    let validated = rect.and_then(ClientRect::validated);
    #[cfg(windows)]
    crate::windows_chrome::set_maximize_rect(&window, validated);
    #[cfg(not(windows))]
    let _ = validated;
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn extend_app_menu(handle: &AppHandle, menu: &tauri::menu::Menu<tauri::Wry>) -> tauri::Result<()> {
    use tauri::menu::{MenuItemBuilder, MenuItemKind, Submenu, WINDOW_SUBMENU_ID};

    let (close_tab_accel, close_window_accel) = close_menu_accelerators(std::env::consts::OS);
    let mut file_menu_updated = false;

    for item in menu.items()? {
        let Some(submenu) = item.as_submenu() else {
            continue;
        };
        let is_file_menu = submenu.text().ok().as_deref() == Some("File");
        let is_window_menu = submenu.id().as_ref() == WINDOW_SUBMENU_ID
            || submenu.text().ok().as_deref() == Some("Window");
        if !is_file_menu && !is_window_menu {
            continue;
        }

        let children = submenu.items()?;
        let mut first_removed_index: Option<usize> = None;
        for (index, child) in children.iter().enumerate() {
            let MenuItemKind::Predefined(predefined) = child else {
                continue;
            };
            if predefined
                .text()
                .ok()
                .is_some_and(|label| is_close_window_predefined_label(&label))
            {
                if first_removed_index.is_none() {
                    first_removed_index = Some(index);
                }
                submenu.remove(predefined)?;
            }
        }

        if is_file_menu {
            let insert_at = first_removed_index.unwrap_or(0);
            let close_tab = MenuItemBuilder::with_id(CLOSE_TAB_MENU_ID, "Close Tab")
                .accelerator(close_tab_accel)
                .build(handle)?;
            let close_window = MenuItemBuilder::with_id(CLOSE_WINDOW_MENU_ID, "Close Window")
                .accelerator(close_window_accel)
                .build(handle)?;
            submenu.insert(&close_window, insert_at)?;
            submenu.insert(&close_tab, insert_at)?;
            file_menu_updated = true;
        }
    }

    if !file_menu_updated {
        let close_tab = MenuItemBuilder::with_id(CLOSE_TAB_MENU_ID, "Close Tab")
            .accelerator(close_tab_accel)
            .build(handle)?;
        let close_window = MenuItemBuilder::with_id(CLOSE_WINDOW_MENU_ID, "Close Window")
            .accelerator(close_window_accel)
            .build(handle)?;
        let file_submenu = Submenu::with_items(handle, "File", true, &[&close_tab, &close_window])?;
        menu.insert(&file_submenu, 0)?;
    }

    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn handle_menu_event(handle: &AppHandle, id: &str) -> bool {
    match id {
        CLOSE_TAB_MENU_ID => {
            let Some(main) = handle.get_webview_window("main") else {
                return true;
            };
            let delivered = handle
                .try_state::<DesktopChromeState>()
                .is_some_and(|state| {
                    state.tab_close.lock().ok().is_some_and(|mut core| {
                        core.dispatch_close_tab(|channel, event| channel.send(event).is_ok())
                    })
                });
            if !delivered {
                crate::commands::close_or_hide_main_window(&main);
            }
            true
        }
        CLOSE_WINDOW_MENU_ID => {
            if let Some(main) = handle.get_webview_window("main") {
                crate::commands::close_or_hide_main_window(&main);
            }
            true
        }
        _ => false,
    }
}

#[cfg(all(desktop, not(any(target_os = "macos", target_os = "linux"))))]
pub fn handle_menu_event(_handle: &AppHandle, _id: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, rc::Rc};

    #[test]
    fn tab_close_core_routes_only_to_live_listener_and_falls_back_when_absent_or_failed() {
        let mut core = TabCloseCore::<Rc<RefCell<Vec<DesktopTabCloseEvent>>>>::default();
        assert!(!core.dispatch_close_tab(|_, _| true));

        let first_events = Rc::new(RefCell::new(Vec::new()));
        let first = core.listen(first_events.clone());
        assert!(core.dispatch_close_tab(|sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert_eq!(*first_events.borrow(), vec![DesktopTabCloseEvent::CloseActiveTab]);

        let second_events = Rc::new(RefCell::new(Vec::new()));
        let second = core.listen(second_events.clone());
        assert!(second.registration_id > first.registration_id);
        core.unlisten(first.registration_id);

        assert!(core.dispatch_close_tab(|sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert_eq!(first_events.borrow().len(), 1);
        assert_eq!(*second_events.borrow(), vec![DesktopTabCloseEvent::CloseActiveTab]);

        // Failed send retires listener and signals fallback to hide window.
        assert!(!core.dispatch_close_tab(|_, _| false));
        assert!(!core.dispatch_close_tab(|_, _| true));

        let third = core.listen(Rc::new(RefCell::new(Vec::new())));
        core.retire();
        assert!(!core.dispatch_close_tab(|_, _| true));
        core.unlisten(third.registration_id);
    }

    #[test]
    fn client_rect_validation_rejects_non_finite_and_non_positive_dimensions() {
        let valid = ClientRect {
            x: 1100.5,
            y: 0.0,
            width: 46.0,
            height: 38.0,
        };
        assert_eq!(valid.validated(), Some(valid));
        for invalid in [
            ClientRect { x: f64::NAN, y: 0.0, width: 46.0, height: 38.0 },
            ClientRect { x: 0.0, y: f64::INFINITY, width: 46.0, height: 38.0 },
            ClientRect { x: 0.0, y: 0.0, width: 0.0, height: 38.0 },
            ClientRect { x: 0.0, y: 0.0, width: 46.0, height: -1.0 },
        ] {
            assert_eq!(invalid.validated(), None);
        }
    }

    #[test]
    fn desktop_chrome_protocol_types_serialize_to_locked_web_contract() {
        assert_eq!(
            serde_json::to_value(DesktopChromeMode::IntegratedLeftControls).unwrap(),
            serde_json::json!("integrated-left-controls")
        );
        assert_eq!(
            serde_json::to_value(DesktopChromeMode::IntegratedRightControls).unwrap(),
            serde_json::json!("integrated-right-controls")
        );
        assert_eq!(
            serde_json::to_value(DesktopChromeMode::NativeFrameStrip).unwrap(),
            serde_json::json!("native-frame-strip")
        );
        assert_eq!(
            serde_json::to_value(DesktopMaximizeButtonState::default()).unwrap(),
            serde_json::json!("idle")
        );
        assert_eq!(
            serde_json::to_value(DesktopMaximizeButtonState::Hover).unwrap(),
            serde_json::json!("hover")
        );
        assert_eq!(
            serde_json::to_value(DesktopMaximizeButtonState::Pressed).unwrap(),
            serde_json::json!("pressed")
        );
        assert_eq!(
            serde_json::to_value(DesktopTabCloseEvent::CloseActiveTab).unwrap(),
            serde_json::json!({ "type": "close_active_tab" })
        );
        assert_eq!(
            serde_json::to_value(DesktopTabCloseListenResult { registration_id: 7 }).unwrap(),
            serde_json::json!({ "registrationId": 7 })
        );
    }

    #[test]
    fn close_window_predefined_label_matcher_handles_mnemonics_and_menu_ids() {
        assert_eq!(CLOSE_TAB_MENU_ID, "desktop-close-tab");
        assert_eq!(CLOSE_WINDOW_MENU_ID, "desktop-close-window");
        assert!(is_close_window_predefined_label("Close Window"));
        assert!(is_close_window_predefined_label("C&lose Window"));
        assert!(is_close_window_predefined_label("Close"));
        assert!(!is_close_window_predefined_label("Close Tab"));
        assert!(!is_close_window_predefined_label("Minimize"));
        assert_eq!(close_menu_accelerators("macos"), ("Cmd+W", "Cmd+Shift+W"));
        assert_eq!(close_menu_accelerators("linux"), ("Ctrl+W", "Ctrl+Shift+W"));
    }

    #[cfg(desktop)]
    #[test]
    fn desktop_chrome_commands_are_registered_in_lockstep_without_raw_events() {
        let build_rs = include_str!("../build.rs");
        let desktop_perms = include_str!("../permissions/desktop-commands.toml");
        let prod_cap = include_str!("../capabilities/desktop.json");
        let dev_conf = include_str!("../tauri.dev.conf.json");

        for cmd in [
            "desktop_tab_close_listen",
            "desktop_tab_close_unlisten",
            "desktop_window_set_maximize_rect",
        ] {
            let quoted = format!("\"{cmd}\"");
            assert!(build_rs.contains(&quoted), "build.rs missing {cmd}");
            assert!(
                desktop_perms.contains(&quoted),
                "permissions/desktop-commands.toml missing {cmd}"
            );
        }
        assert!(!prod_cap.contains("core:event:"));
        assert!(!dev_conf.contains("core:event:"));
    }
}
