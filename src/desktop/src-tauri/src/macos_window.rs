use crate::{
    desktop_chrome::{DesktopChromeMode, DesktopMaximizeButtonState},
    native_geometry::GeometrySnapshot,
};
use block2::RcBlock;
use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, ProtocolObject},
    MainThreadMarker,
};
use objc2_app_kit::{NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSRect};
use std::{
    ptr::NonNull,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{Manager, WebviewWindow};

struct FullscreenExitObserver {
    tokens: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    _block: RcBlock<dyn Fn(NonNull<NSNotification>)>,
}

unsafe impl Send for FullscreenExitObserver {}

impl Drop for FullscreenExitObserver {
    fn drop(&mut self) {
        let center = NSNotificationCenter::defaultCenter();
        unsafe {
            for token in &self.tokens {
                let observer = &*Retained::as_ptr(token).cast::<AnyObject>();
                center.removeObserver(observer);
            }
        }
    }
}

static FULLSCREEN_EXIT_OBSERVER: Mutex<Option<FullscreenExitObserver>> = Mutex::new(None);
static FULLSCREEN_EXIT_GENERATION: AtomicU64 = AtomicU64::new(0);

fn install_fullscreen_exit_observer(
    object: &AnyObject,
    on_change: impl Fn() + 'static,
) -> FullscreenExitObserver {
    let block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
        on_change();
    });
    let center = NSNotificationCenter::defaultCenter();
    let tokens = unsafe {
        [
            NSWindowDidEnterFullScreenNotification,
            NSWindowDidExitFullScreenNotification,
        ]
        .into_iter()
        .map(|name| {
            center.addObserverForName_object_queue_usingBlock(
                Some(name),
                Some(object),
                None,
                &block,
            )
        })
        .collect()
    };
    FullscreenExitObserver {
        tokens,
        _block: block,
    }
}

pub fn observe_fullscreen_exit(window: &WebviewWindow) {
    let generation = FULLSCREEN_EXIT_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let target = window.clone();
    let register = move || {
        if FULLSCREEN_EXIT_GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let Ok(pointer) = target.ns_window() else {
            return;
        };
        let native_window = pointer.cast::<AnyObject>();
        if native_window.is_null() {
            return;
        }
        let app = target.app_handle().clone();
        let observer = install_fullscreen_exit_observer(unsafe { &*native_window }, move || {
            if let Some(webview) = app.get_webview_window("main") {
                crate::native_geometry::changed(&webview);
            }
        });
        let previous = FULLSCREEN_EXIT_OBSERVER.lock().ok().and_then(|mut slot| {
            if FULLSCREEN_EXIT_GENERATION.load(Ordering::SeqCst) == generation {
                slot.replace(observer)
            } else {
                Some(observer)
            }
        });
        drop(previous);
    };
    if MainThreadMarker::new().is_some() {
        register();
    } else {
        let _ = window.run_on_main_thread(register);
    }
}

pub fn retire_fullscreen_exit_observer() {
    FULLSCREEN_EXIT_GENERATION.fetch_add(1, Ordering::SeqCst);
    let previous = FULLSCREEN_EXIT_OBSERVER
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    drop(previous);
}

fn validate_top_inset(top: f64, fullscreen: bool) -> Result<f64, String> {
    if !fullscreen && (!top.is_finite() || top <= 0.0) {
        return Err("geometry_caption_unavailable".into());
    }
    Ok(top)
}

const MACOS_TRAFFIC_LIGHT_TRAILING_PADDING: f64 = 8.0;
const MACOS_DEFAULT_LEFT_INSET: f64 = 80.0;

fn caption_visible(fullscreen: bool) -> bool {
    !fullscreen
}

fn compute_traffic_light_top_inset(
    rect_y: f64,
    rect_height: f64,
    bounds_y: f64,
    view_height: f64,
    flipped: bool,
) -> Option<f64> {
    if !rect_y.is_finite()
        || !rect_height.is_finite()
        || rect_height <= 0.0
        || !bounds_y.is_finite()
        || !view_height.is_finite()
        || view_height <= 0.0
    {
        return None;
    }
    let button_bottom = if flipped {
        rect_y - bounds_y + rect_height
    } else {
        view_height - (rect_y - bounds_y)
    };
    let center_y = button_bottom - rect_height / 2.0;
    let extent = button_bottom.max(2.0 * center_y);
    extent.is_finite().then_some(extent)
}

fn compute_traffic_light_left_inset(
    max_button_right: f64,
    viewport_width: f64,
    fullscreen: bool,
) -> f64 {
    if fullscreen || !viewport_width.is_finite() || viewport_width <= 0.0 {
        return 0.0;
    }
    if max_button_right.is_finite() && max_button_right > 0.0 {
        (max_button_right + MACOS_TRAFFIC_LIGHT_TRAILING_PADDING).clamp(0.0, viewport_width)
    } else {
        MACOS_DEFAULT_LEFT_INSET.clamp(0.0, viewport_width)
    }
}

pub fn measure_geometry(
    window: &WebviewWindow,
    pointer: *mut std::ffi::c_void,
) -> Result<GeometrySnapshot, String> {
    unsafe {
        if pointer.is_null() {
            return Err("geometry_view_unavailable".into());
        }
        let view = pointer.cast::<AnyObject>();
        let native_window = window
            .ns_window()
            .map_err(|_| "geometry_window_unavailable")?
            as *mut AnyObject;
        let attached: *mut AnyObject = msg_send![view, window];
        if attached != native_window {
            return Err("geometry_view_unavailable".into());
        }
        let bounds: NSRect = msg_send![view, bounds];
        let width = bounds.size.width;
        let height = bounds.size.height;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return Err("geometry_size_unavailable".into());
        }
        let layout: NSRect = msg_send![native_window, contentLayoutRect];
        if !layout.size.width.is_finite()
            || !layout.size.height.is_finite()
            || layout.size.width <= 0.0
            || layout.size.height <= 0.0
        {
            return Err("geometry_layout_unavailable".into());
        }
        let safe: NSRect =
            msg_send![view, convertRect: layout, fromView: std::ptr::null::<AnyObject>()];
        if ![
            bounds.origin.x,
            bounds.origin.y,
            safe.origin.x,
            safe.origin.y,
            safe.size.width,
            safe.size.height,
        ]
        .iter()
        .all(|value| value.is_finite())
            || safe.size.width < 0.0
            || safe.size.height < 0.0
        {
            return Err("geometry_layout_unavailable".into());
        }
        let flipped: bool = msg_send![view, isFlipped];
        let left = (safe.origin.x - bounds.origin.x).clamp(0.0, width);
        let right =
            (bounds.origin.x + width - safe.origin.x - safe.size.width).clamp(0.0, width - left);
        let low = (safe.origin.y - bounds.origin.y).clamp(0.0, height);
        let high =
            (bounds.origin.y + height - safe.origin.y - safe.size.height).clamp(0.0, height - low);
        let (mut top, bottom) = if flipped { (low, high) } else { (high, low) };
        let fullscreen = window
            .is_fullscreen()
            .map_err(|_| "geometry_window_unavailable")?;
        let mut max_button_right: f64 = 0.0;
        if !fullscreen {
            for button_type in [0usize, 1, 2] {
                let button: *mut AnyObject =
                    msg_send![native_window, standardWindowButton: button_type];
                if button.is_null() {
                    continue;
                }
                let button_window: *mut AnyObject = msg_send![button, window];
                if button_window != native_window {
                    continue;
                }
                let hidden: bool = msg_send![button, isHidden];
                if hidden {
                    continue;
                }
                let button_bounds: NSRect = msg_send![button, bounds];
                let rect: NSRect = msg_send![view, convertRect: button_bounds, fromView: button];
                if let Some(extent) = compute_traffic_light_top_inset(
                    rect.origin.y,
                    rect.size.height,
                    bounds.origin.y,
                    height,
                    flipped,
                ) {
                    top = top.max(extent.clamp(0.0, height - bottom));
                }
                let button_right = (rect.origin.x + rect.size.width - bounds.origin.x).clamp(0.0, width);
                max_button_right = max_button_right.max(button_right);
            }
        }
        let top = validate_top_inset(top, fullscreen)?;
        let left_inset = compute_traffic_light_left_inset(max_button_right, width, fullscreen);
        let maximized = window.is_maximized().unwrap_or(false);
        Ok(GeometrySnapshot {
            top,
            right,
            bottom,
            left,
            viewport_width: width,
            viewport_height: height,
            caption: caption_visible(fullscreen),
            zoom: None,
            chrome_mode: Some(DesktopChromeMode::IntegratedLeftControls),
            left_inset: Some(left_inset),
            right_inset: Some(0.0),
            is_fullscreen: Some(fullscreen),
            is_maximized: Some(maximized),
            supports_snap_hover: Some(false),
            maximize_button_state: Some(DesktopMaximizeButtonState::Idle),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::NSObject;
    use std::sync::{atomic::AtomicUsize, Arc};

    #[test]
    fn fullscreen_observer_handles_enter_and_exit_for_window_and_retires_cleanly() {
        let target = NSObject::new();
        let other = NSObject::new();
        let target_ref: &AnyObject = target.as_ref();
        let other_ref: &AnyObject = other.as_ref();
        let center = NSNotificationCenter::defaultCenter();

        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let observer = install_fullscreen_exit_observer(target_ref, move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });

        unsafe {
            center.postNotificationName_object(NSWindowDidExitFullScreenNotification, Some(other_ref));
            center.postNotificationName_object(NSWindowDidExitFullScreenNotification, None);
            center.postNotificationName_object(NSWindowDidEnterFullScreenNotification, Some(other_ref));
            center.postNotificationName_object(NSWindowDidEnterFullScreenNotification, None);
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        unsafe {
            center.postNotificationName_object(
                NSWindowDidEnterFullScreenNotification,
                Some(target_ref),
            );
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        unsafe {
            center.postNotificationName_object(
                NSWindowDidExitFullScreenNotification,
                Some(target_ref),
            );
        }
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        let replacement_hits = Arc::new(AtomicUsize::new(0));
        let replacement_counter = replacement_hits.clone();
        drop(observer);
        let replacement = install_fullscreen_exit_observer(target_ref, move || {
            replacement_counter.fetch_add(1, Ordering::SeqCst);
        });

        unsafe {
            center.postNotificationName_object(
                NSWindowDidEnterFullScreenNotification,
                Some(target_ref),
            );
            center.postNotificationName_object(
                NSWindowDidExitFullScreenNotification,
                Some(target_ref),
            );
        }
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(replacement_hits.load(Ordering::SeqCst), 2);

        drop(replacement);
        unsafe {
            center.postNotificationName_object(
                NSWindowDidEnterFullScreenNotification,
                Some(target_ref),
            );
            center.postNotificationName_object(
                NSWindowDidExitFullScreenNotification,
                Some(target_ref),
            );
        }
        assert_eq!(replacement_hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn caption_is_disabled_in_fullscreen() {
        assert!(caption_visible(false));
        assert!(!caption_visible(true));
    }

    #[test]
    fn rejects_transient_zero_top_inset_outside_fullscreen_only() {
        assert_eq!(validate_top_inset(32.0, false), Ok(32.0));
        assert_eq!(
            validate_top_inset(0.0, false),
            Err("geometry_caption_unavailable".into())
        );
        assert_eq!(
            validate_top_inset(-1.0, false),
            Err("geometry_caption_unavailable".into())
        );
        assert_eq!(
            validate_top_inset(f64::NAN, false),
            Err("geometry_caption_unavailable".into())
        );
        assert_eq!(validate_top_inset(0.0, true), Ok(0.0));
    }

    #[test]
    fn traffic_light_top_inset_centers_buttons_in_both_coordinate_systems() {
        let inset = compute_traffic_light_top_inset;
        assert_eq!(inset(12.0, 14.0, 0.0, 800.0, true), Some(38.0));
        assert_eq!(inset(774.0, 14.0, 0.0, 800.0, false), Some(38.0));
        assert_eq!(inset(23.0, 12.0, 10.0, 800.0, true), Some(38.0));
        assert_eq!(inset(785.0, 12.0, 10.0, 800.0, false), Some(38.0));
        assert_eq!(inset(14.0, 14.0, 0.0, 800.0, true), Some(42.0));
        assert_eq!(inset(-3.0, 14.0, 0.0, 800.0, true), Some(11.0));
    }

    #[test]
    fn traffic_light_top_inset_ignores_invalid_or_overflowing_geometry() {
        let inset = compute_traffic_light_top_inset;
        for size in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(inset(12.0, size, 0.0, 800.0, true), None);
            assert_eq!(inset(12.0, 14.0, 0.0, size, true), None);
        }
        assert_eq!(inset(f64::NAN, 14.0, 0.0, 800.0, true), None);
        assert_eq!(inset(12.0, 14.0, f64::INFINITY, 800.0, false), None);
        assert_eq!(inset(f64::MAX, 14.0, 0.0, 800.0, true), None);
    }

    #[test]
    fn traffic_light_left_inset_measures_live_edge_with_padding_and_clears_in_fullscreen() {
        assert_eq!(compute_traffic_light_left_inset(70.0, 1200.0, false), 78.0);
        assert_eq!(compute_traffic_light_left_inset(0.0, 1200.0, false), 80.0);
        assert_eq!(compute_traffic_light_left_inset(70.0, 1200.0, true), 0.0);
        assert_eq!(compute_traffic_light_left_inset(500.0, 400.0, false), 400.0);
        assert_eq!(compute_traffic_light_left_inset(f64::NAN, 1200.0, false), 80.0);
    }
}
