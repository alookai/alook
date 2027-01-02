use crate::current_listener::CurrentListener;
use crate::native_command_guard::guard;
use serde::Serialize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};

const NETWORK_CHANGE_DEBOUNCE: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowLifecycleEvent {
    Suspended,
    Resumed,
    NetworkChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkChangeDisposition {
    Emitted,
    Suspended,
    Debounced,
    NoListener,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowLifecycleListenResult {
    pub registration_id: u64,
    pub suspended: bool,
}

struct WindowLifecycleCore<T> {
    window_suspended: bool,
    os_suspended: bool,
    pending_network_changed: bool,
    listeners: CurrentListener<T>,
    last_network_changed_at: Option<Instant>,
}

impl<T> Default for WindowLifecycleCore<T> {
    fn default() -> Self {
        Self {
            window_suspended: false,
            os_suspended: false,
            pending_network_changed: false,
            listeners: CurrentListener::default(),
            last_network_changed_at: None,
        }
    }
}

impl<T> WindowLifecycleCore<T> {
    fn is_suspended(&self) -> bool {
        self.window_suspended || self.os_suspended
    }

    fn listen(&mut self, channel: T) -> WindowLifecycleListenResult {
        let registration_id = self.listeners.install(channel);
        WindowLifecycleListenResult {
            registration_id,
            suspended: self.is_suspended(),
        }
    }

    fn unlisten(&mut self, registration_id: u64) {
        self.listeners.remove(registration_id);
    }

    fn retire(&mut self) {
        self.listeners.retire();
        self.pending_network_changed = false;
    }

    fn emit_state_at(
        &mut self,
        suspended: bool,
        now: Instant,
        mut send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) {
        let event = if suspended {
            WindowLifecycleEvent::Suspended
        } else {
            WindowLifecycleEvent::Resumed
        };
        self.listeners.notify(|channel| send(channel, event));
        if !suspended && std::mem::take(&mut self.pending_network_changed) {
            self.last_network_changed_at = Some(now);
            self.listeners
                .notify(|channel| send(channel, WindowLifecycleEvent::NetworkChanged));
        }
    }

    #[cfg(any(mobile, test))]
    fn record_at(
        &mut self,
        suspended: bool,
        now: Instant,
        send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) {
        self.window_suspended = suspended;
        self.os_suspended = false;
        self.emit_state_at(suspended, now, send);
    }

    #[cfg(any(mobile, test))]
    fn record(&mut self, suspended: bool, send: impl FnMut(&T, WindowLifecycleEvent) -> bool) {
        self.record_at(suspended, Instant::now(), send);
    }

    #[cfg(any(desktop, test))]
    fn record_transition_at(
        &mut self,
        suspended: bool,
        now: Instant,
        send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) -> bool {
        let prev = self.is_suspended();
        self.window_suspended = suspended;
        let next = self.is_suspended();
        if prev == next {
            return false;
        }
        self.emit_state_at(next, now, send);
        true
    }

    #[cfg(any(desktop, test))]
    fn record_transition(
        &mut self,
        suspended: bool,
        send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) -> bool {
        self.record_transition_at(suspended, Instant::now(), send)
    }

    #[cfg(any(target_os = "linux", test))]
    fn record_os_transition_at(
        &mut self,
        os_suspended: bool,
        now: Instant,
        send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) -> (bool, bool) {
        let os_resumed = self.os_suspended && !os_suspended;
        let prev = self.is_suspended();
        self.os_suspended = os_suspended;
        let next = self.is_suspended();
        if prev != next {
            self.emit_state_at(next, now, send);
            (true, os_resumed)
        } else {
            (false, os_resumed)
        }
    }

    #[cfg(any(target_os = "linux", test))]
    fn record_os_transition(
        &mut self,
        os_suspended: bool,
        send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) -> (bool, bool) {
        self.record_os_transition_at(os_suspended, Instant::now(), send)
    }

    fn record_network_changed_at(
        &mut self,
        now: Instant,
        mut send: impl FnMut(&T, WindowLifecycleEvent) -> bool,
    ) -> NetworkChangeDisposition {
        if self.is_suspended() {
            self.pending_network_changed = true;
            return NetworkChangeDisposition::Suspended;
        }
        if self
            .last_network_changed_at
            .is_some_and(|prev| now.saturating_duration_since(prev) < NETWORK_CHANGE_DEBOUNCE)
        {
            return NetworkChangeDisposition::Debounced;
        }
        self.last_network_changed_at = Some(now);
        let delivered = self
            .listeners
            .notify(|channel| send(channel, WindowLifecycleEvent::NetworkChanged));
        if delivered {
            NetworkChangeDisposition::Emitted
        } else {
            NetworkChangeDisposition::NoListener
        }
    }
}

#[derive(Default)]
pub struct WindowLifecycleState {
    core: Mutex<WindowLifecycleCore<Channel<WindowLifecycleEvent>>>,
}

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

pub fn register_app_handle(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
}

pub fn retire_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<WindowLifecycleState>() {
        if let Ok(mut core) = state.core.lock() {
            core.retire();
        }
    }
}

#[cfg(mobile)]
pub fn record_lifecycle(app: &AppHandle, suspended: bool) {
    if let Some(state) = app.try_state::<WindowLifecycleState>() {
        if let Ok(mut core) = state.core.lock() {
            core.record(suspended, |channel, event| channel.send(event).is_ok());
        }
    }
}

pub fn record_network_changed(app: &AppHandle) -> NetworkChangeDisposition {
    let disposition = app
        .try_state::<WindowLifecycleState>()
        .and_then(|state| {
            state.core.lock().ok().map(|mut core| {
                core.record_network_changed_at(Instant::now(), |channel, event| {
                    channel.send(event).is_ok()
                })
            })
        })
        .unwrap_or(NetworkChangeDisposition::NoListener);
    #[cfg(desktop)]
    if matches!(
        disposition,
        NetworkChangeDisposition::Emitted | NetworkChangeDisposition::NoListener
    ) {
        crate::updater::trigger_wake_or_reconnect_check(app);
    }
    disposition
}

pub fn notify_network_changed() -> NetworkChangeDisposition {
    APP_HANDLE
        .get()
        .map_or(NetworkChangeDisposition::NoListener, record_network_changed)
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn alook_network_changed() {
    notify_network_changed();
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_ai_alook_android_StartupLog_networkChanged(
    _env: *mut std::ffi::c_void,
    _class: *mut std::ffi::c_void,
) {
    notify_network_changed();
}

#[cfg(desktop)]
pub fn record_transition(app: &AppHandle, suspended: bool) {
    let transitioned = app.try_state::<WindowLifecycleState>().is_some_and(|state| {
        state.core.lock().ok().is_some_and(|mut core| {
            core.record_transition(suspended, |channel, event| channel.send(event).is_ok())
        })
    });
    if transitioned && !suspended {
        crate::updater::trigger_wake_or_reconnect_check(app);
    }
}

#[cfg(target_os = "linux")]
pub fn record_os_transition(app: &AppHandle, os_suspended: bool) {
    let os_resumed = app.try_state::<WindowLifecycleState>().is_some_and(|state| {
        state.core.lock().ok().is_some_and(|mut core| {
            let (_emitted, resumed) =
                core.record_os_transition(os_suspended, |channel, event| channel.send(event).is_ok());
            resumed
        })
    });
    if os_resumed {
        crate::updater::trigger_wake_or_reconnect_check(app);
    }
}

#[tauri::command]
pub fn window_lifecycle_listen(
    window: WebviewWindow,
    channel: Channel<WindowLifecycleEvent>,
) -> Result<WindowLifecycleListenResult, &'static str> {
    guard(&window)?;
    let state = window
        .app_handle()
        .try_state::<WindowLifecycleState>()
        .ok_or("lifecycle_unavailable")?;
    let mut core = state.core.lock().map_err(|_| "lifecycle_unavailable")?;
    Ok(core.listen(channel))
}

#[tauri::command]
pub fn window_lifecycle_unlisten(
    window: WebviewWindow,
    registration_id: u64,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = window
        .app_handle()
        .try_state::<WindowLifecycleState>()
        .ok_or("lifecycle_unavailable")?;
    let mut core = state.core.lock().map_err(|_| "lifecycle_unavailable")?;
    core.unlisten(registration_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        NetworkChangeDisposition, WindowLifecycleCore, WindowLifecycleEvent,
        NETWORK_CHANGE_DEBOUNCE,
    };
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    #[test]
    fn listen_returns_current_suspended_snapshot_and_retire_preserves_os_state() {
        let mut core = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let first_events = Rc::new(RefCell::new(Vec::new()));
        let first = core.listen(first_events.clone());
        assert!(!first.suspended);

        core.record(true, |sink, event| {
            sink.borrow_mut().push(event);
            true
        });
        assert_eq!(
            *first_events.borrow(),
            vec![WindowLifecycleEvent::Suspended]
        );

        // Navigation retires the channel without forgetting that the OS window is suspended.
        core.retire();
        let second_events = Rc::new(RefCell::new(Vec::new()));
        let second = core.listen(second_events.clone());
        assert!(second.suspended);
        assert!(second.registration_id > first.registration_id);

        // Stale unlisten from the previous document cannot remove the active channel.
        core.unlisten(first.registration_id);
        core.record(false, |sink, event| {
            sink.borrow_mut().push(event);
            true
        });
        assert_eq!(*second_events.borrow(), vec![WindowLifecycleEvent::Resumed]);

        // Active unlisten stops further delivery while still tracking OS state.
        core.unlisten(second.registration_id);
        core.record(true, |sink, event| {
            sink.borrow_mut().push(event);
            true
        });
        assert_eq!(*second_events.borrow(), vec![WindowLifecycleEvent::Resumed]);

        let third = core.listen(Rc::new(RefCell::new(Vec::new())));
        assert!(third.suspended);
    }

    #[test]
    fn failed_channel_send_retires_listener_cleanly() {
        let mut core = WindowLifecycleCore::<u8>::default();
        let first = core.listen(1);
        assert_eq!(first.registration_id, 1);
        core.record(true, |_, _| false);
        core.record(false, |_, _| panic!("retired channel must not be called"));
    }

    #[test]
    fn record_transition_emits_only_on_suspended_state_change() {
        let mut core = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let events = Rc::new(RefCell::new(Vec::new()));
        core.listen(events.clone());

        // Redundant resumed while already active is ignored.
        assert!(!core.record_transition(false, |sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert!(events.borrow().is_empty());

        // Active -> suspended emits once; repeated suspended is ignored.
        assert!(core.record_transition(true, |sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert!(!core.record_transition(true, |sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert_eq!(*events.borrow(), vec![WindowLifecycleEvent::Suspended]);

        // Suspended -> resumed emits once.
        assert!(core.record_transition(false, |sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert_eq!(
            *events.borrow(),
            vec![
                WindowLifecycleEvent::Suspended,
                WindowLifecycleEvent::Resumed
            ]
        );
    }

    #[test]
    fn network_changed_serializes_as_snake_case_and_preserves_suspended_state() {
        assert_eq!(
            serde_json::to_string(&WindowLifecycleEvent::NetworkChanged).unwrap(),
            "\"network_changed\""
        );

        let mut core = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let events = Rc::new(RefCell::new(Vec::new()));
        core.listen(events.clone());

        let t0 = Instant::now();
        assert_eq!(
            core.record_network_changed_at(t0, |sink, event| {
                sink.borrow_mut().push(event);
                true
            }),
            NetworkChangeDisposition::Emitted
        );
        assert_eq!(
            *events.borrow(),
            vec![WindowLifecycleEvent::NetworkChanged]
        );

        // Rapid duplicate within debounce window is suppressed.
        assert_eq!(
            core.record_network_changed_at(
                t0 + NETWORK_CHANGE_DEBOUNCE - Duration::from_millis(1),
                |sink, event| {
                    sink.borrow_mut().push(event);
                    true
                }
            ),
            NetworkChangeDisposition::Debounced
        );
        assert_eq!(events.borrow().len(), 1);

        // Network change while suspended (window or OS) is suppressed and preserves suspended state.
        core.record(true, |sink, event| {
            sink.borrow_mut().push(event);
            true
        });
        assert_eq!(
            core.record_network_changed_at(
                t0 + NETWORK_CHANGE_DEBOUNCE,
                |sink, event| {
                    sink.borrow_mut().push(event);
                    true
                }
            ),
            NetworkChangeDisposition::Suspended
        );
        let snapshot = core.listen(Rc::new(RefCell::new(Vec::new())));
        assert!(snapshot.suspended);
        assert_eq!(
            *events.borrow(),
            vec![
                WindowLifecycleEvent::NetworkChanged,
                WindowLifecycleEvent::Suspended,
            ]
        );

        // Resuming drains the latched network_changed right after Resumed and arms debounce.
        let resumed_events = Rc::new(RefCell::new(Vec::new()));
        core.listen(resumed_events.clone());
        let t_resume = t0 + NETWORK_CHANGE_DEBOUNCE * 2;
        core.record_at(false, t_resume, |sink, event| {
            sink.borrow_mut().push(event);
            true
        });
        assert_eq!(
            *resumed_events.borrow(),
            vec![
                WindowLifecycleEvent::Resumed,
                WindowLifecycleEvent::NetworkChanged,
            ]
        );
        // Post-resume bounce inside 500ms debounce window is suppressed.
        assert_eq!(
            core.record_network_changed_at(
                t_resume + NETWORK_CHANGE_DEBOUNCE - Duration::from_millis(1),
                |sink, event| {
                    sink.borrow_mut().push(event);
                    true
                }
            ),
            NetworkChangeDisposition::Debounced
        );
        assert_eq!(resumed_events.borrow().len(), 2);

        // Once debounce elapses, subsequent foreground network_changed delivers normally.
        assert_eq!(
            core.record_network_changed_at(
                t_resume + NETWORK_CHANGE_DEBOUNCE,
                |sink, event| {
                    sink.borrow_mut().push(event);
                    true
                }
            ),
            NetworkChangeDisposition::Emitted
        );
        assert_eq!(
            *resumed_events.borrow(),
            vec![
                WindowLifecycleEvent::Resumed,
                WindowLifecycleEvent::NetworkChanged,
                WindowLifecycleEvent::NetworkChanged,
            ]
        );

        // OS-level suspension (screen lock / sleep) also suppresses immediate delivery.
        core.record_os_transition_at(true, t_resume + NETWORK_CHANGE_DEBOUNCE, |sink, event| {
            sink.borrow_mut().push(event);
            true
        });
        assert_eq!(
            core.record_network_changed_at(
                t_resume + NETWORK_CHANGE_DEBOUNCE * 2,
                |sink, event| {
                    sink.borrow_mut().push(event);
                    true
                }
            ),
            NetworkChangeDisposition::Suspended
        );
        assert!(core.is_suspended());
        assert_eq!(
            *resumed_events.borrow(),
            vec![
                WindowLifecycleEvent::Resumed,
                WindowLifecycleEvent::NetworkChanged,
                WindowLifecycleEvent::NetworkChanged,
                WindowLifecycleEvent::Suspended,
            ]
        );
    }

    #[test]
    fn latched_background_network_changes_coalesce_across_all_resume_paths_and_clear_on_retire() {
        let t0 = Instant::now();

        // 1. Mobile record_at: multiple suspended network changes + redundant record(true) coalesce into one drain.
        let mut mobile = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let mobile_events = Rc::new(RefCell::new(Vec::new()));
        mobile.listen(mobile_events.clone());
        mobile.record_at(true, t0, |s, e| {
            s.borrow_mut().push(e);
            true
        });
        assert_eq!(
            mobile.record_network_changed_at(t0 + Duration::from_millis(10), |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            NetworkChangeDisposition::Suspended
        );
        assert_eq!(
            mobile.record_network_changed_at(t0 + Duration::from_millis(20), |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            NetworkChangeDisposition::Suspended
        );
        // Redundant suspended event preserves latch.
        mobile.record_at(true, t0 + Duration::from_millis(30), |s, e| {
            s.borrow_mut().push(e);
            true
        });
        mobile.record_at(false, t0 + Duration::from_millis(100), |s, e| {
            s.borrow_mut().push(e);
            true
        });
        assert_eq!(
            *mobile_events.borrow(),
            vec![
                WindowLifecycleEvent::Suspended,
                WindowLifecycleEvent::Suspended,
                WindowLifecycleEvent::Resumed,
                WindowLifecycleEvent::NetworkChanged,
            ]
        );

        // 2. Desktop record_transition_at + Linux combined suspend preserves latch until both clear.
        let mut linux = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let linux_events = Rc::new(RefCell::new(Vec::new()));
        linux.listen(linux_events.clone());
        assert_eq!(
            linux.record_os_transition_at(true, t0, |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            (true, false)
        );
        assert!(!linux.record_transition_at(true, t0 + Duration::from_millis(5), |s, e| {
            s.borrow_mut().push(e);
            true
        }));
        assert_eq!(
            linux.record_network_changed_at(t0 + Duration::from_millis(15), |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            NetworkChangeDisposition::Suspended
        );
        // OS unlock while window is still hidden keeps latch pending.
        assert_eq!(
            linux.record_os_transition_at(false, t0 + Duration::from_millis(25), |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            (false, true)
        );
        assert_eq!(*linux_events.borrow(), vec![WindowLifecycleEvent::Suspended]);
        // Showing window now emits Resumed then drained NetworkChanged.
        assert!(linux.record_transition_at(false, t0 + Duration::from_millis(50), |s, e| {
            s.borrow_mut().push(e);
            true
        }));
        assert_eq!(
            *linux_events.borrow(),
            vec![
                WindowLifecycleEvent::Suspended,
                WindowLifecycleEvent::Resumed,
                WindowLifecycleEvent::NetworkChanged,
            ]
        );

        // 3. Pure OS suspend -> OS resume drains latched NetworkChanged directly.
        let mut os_only = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let os_events = Rc::new(RefCell::new(Vec::new()));
        os_only.listen(os_events.clone());
        os_only.record_os_transition_at(true, t0, |s, e| {
            s.borrow_mut().push(e);
            true
        });
        assert_eq!(
            os_only.record_network_changed_at(t0 + Duration::from_millis(5), |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            NetworkChangeDisposition::Suspended
        );
        assert_eq!(
            os_only.record_os_transition_at(false, t0 + Duration::from_millis(50), |s, e| {
                s.borrow_mut().push(e);
                true
            }),
            (true, true)
        );
        assert_eq!(
            *os_events.borrow(),
            vec![
                WindowLifecycleEvent::Suspended,
                WindowLifecycleEvent::Resumed,
                WindowLifecycleEvent::NetworkChanged,
            ]
        );

        // 4. retire() clears pending_network_changed so a navigated document does not get stale events.
        let mut nav = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        nav.listen(Rc::new(RefCell::new(Vec::new())));
        nav.record_at(true, t0, |_, _| true);
        assert_eq!(
            nav.record_network_changed_at(t0 + Duration::from_millis(10), |_, _| true),
            NetworkChangeDisposition::Suspended
        );
        nav.retire();
        let post_nav = Rc::new(RefCell::new(Vec::new()));
        nav.listen(post_nav.clone());
        nav.record_at(false, t0 + Duration::from_millis(50), |s, e| {
            s.borrow_mut().push(e);
            true
        });
        assert_eq!(*post_nav.borrow(), vec![WindowLifecycleEvent::Resumed]);

        // 5. Failed send on Resumed retires channel before drained NetworkChanged is attempted.
        let mut broken = WindowLifecycleCore::<u8>::default();
        broken.listen(1);
        broken.record_at(true, t0, |_, _| true);
        assert_eq!(
            broken.record_network_changed_at(t0 + Duration::from_millis(10), |_, _| true),
            NetworkChangeDisposition::Suspended
        );
        let mut seen = Vec::new();
        broken.record_at(false, t0 + Duration::from_millis(20), |_, e| {
            seen.push(e);
            false
        });
        assert_eq!(seen, vec![WindowLifecycleEvent::Resumed]);
    }

    #[test]
    fn failed_network_changed_send_retires_listener_cleanly() {
        let mut core = WindowLifecycleCore::<u8>::default();
        core.listen(1);
        let t0 = Instant::now();
        assert_eq!(
            core.record_network_changed_at(t0, |_, _| false),
            NetworkChangeDisposition::NoListener
        );
        assert_eq!(
            core.record_network_changed_at(
                t0 + NETWORK_CHANGE_DEBOUNCE,
                |_, _| panic!("retired channel must not be called")
            ),
            NetworkChangeDisposition::NoListener
        );
    }

    #[test]
    fn os_lock_and_sleep_compose_with_hidden_window_without_false_resume() {
        let mut core = WindowLifecycleCore::<Rc<RefCell<Vec<WindowLifecycleEvent>>>>::default();
        let events = Rc::new(RefCell::new(Vec::new()));
        core.listen(events.clone());

        // Visible window + OS lock -> Suspended.
        assert_eq!(
            core.record_os_transition(true, |sink, event| {
                sink.borrow_mut().push(event);
                true
            }),
            (true, false)
        );
        assert_eq!(*events.borrow(), vec![WindowLifecycleEvent::Suspended]);

        // Window hides while locked -> still Suspended, no duplicate event.
        assert!(!core.record_transition(true, |sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert_eq!(events.borrow().len(), 1);

        // OS unlocks while window is still hidden -> os_resumed=true (updater wake),
        // but effective state stays Suspended (no false Web Resumed).
        assert_eq!(
            core.record_os_transition(false, |sink, event| {
                sink.borrow_mut().push(event);
                true
            }),
            (false, true)
        );
        assert_eq!(events.borrow().len(), 1);
        assert!(core.is_suspended());

        // Showing the window now emits Resumed.
        assert!(core.record_transition(false, |sink, event| {
            sink.borrow_mut().push(event);
            true
        }));
        assert_eq!(
            *events.borrow(),
            vec![
                WindowLifecycleEvent::Suspended,
                WindowLifecycleEvent::Resumed
            ]
        );
    }
}
