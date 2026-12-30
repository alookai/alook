#[cfg(desktop)]
use std::sync::{Mutex, OnceLock};
use tauri::WebviewWindow;
#[cfg(mobile)]
use tauri::{AppHandle, Manager};
#[cfg(desktop)]
use tauri::{image::Image, AppHandle, Manager};

#[cfg(desktop)]
pub const MAIN_TRAY_ID: &str = "main-tray";

const MAX_BADGE_COUNT: u32 = 99_999;

#[cfg(any(target_os = "windows", target_os = "linux", test))]
const COLOR_TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/tray-windows-linux-color.png");
#[cfg(any(target_os = "macos", test))]
const MACOS_TEMPLATE_TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/tray-macos-template.png");

#[cfg(any(target_os = "windows", target_os = "linux", test))]
const BADGE_RED: [u8; 4] = [229, 72, 77, 255];
#[cfg(any(target_os = "windows", test))]
const BADGE_WHITE: [u8; 4] = [255, 255, 255, 255];
#[cfg(any(target_os = "windows", target_os = "linux", test))]
const BADGE_HALO: [u8; 4] = [20, 20, 24, 210];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct UnreadBadgeState {
    pub count: u32,
    pub has_unread: bool,
}

impl UnreadBadgeState {
    pub(crate) fn normalize(count: u32, has_unread: bool) -> Self {
        let clamped = count.min(MAX_BADGE_COUNT);
        Self {
            count: clamped,
            has_unread: has_unread || clamped > 0,
        }
    }
}

#[cfg(desktop)]
#[derive(Default)]
struct DesktopBadgeCache {
    last: Option<UnreadBadgeState>,
    exited: bool,
}

#[cfg(desktop)]
impl DesktopBadgeCache {
    fn apply_with<FW, FT>(
        &mut self,
        state: UnreadBadgeState,
        apply_window: FW,
        apply_tray: FT,
    ) -> bool
    where
        FW: FnOnce(UnreadBadgeState),
        FT: FnOnce(bool),
    {
        if self.exited || self.last == Some(state) {
            return false;
        }
        let previous = self.last.replace(state);
        apply_window(state);
        if previous.map(|prev| prev.has_unread) != Some(state.has_unread) {
            apply_tray(state.has_unread);
        }
        true
    }

    fn clear_on_exit_with<FW, FT>(&mut self, apply_window: FW, apply_tray: FT) -> bool
    where
        FW: FnOnce(UnreadBadgeState),
        FT: FnOnce(bool),
    {
        self.exited = true;
        let clear = UnreadBadgeState::default();
        let had_unread = self
            .last
            .replace(clear)
            .is_some_and(|state| state.has_unread || state.count > 0);
        if !had_unread {
            return false;
        }
        apply_window(clear);
        apply_tray(false);
        true
    }
}

#[cfg(desktop)]
static LAST_DESKTOP_BADGE: Mutex<DesktopBadgeCache> = Mutex::new(DesktopBadgeCache {
    last: None,
    exited: false,
});
#[cfg(any(target_os = "windows", target_os = "linux"))]
static UNREAD_COLOR_TRAY_ICON: OnceLock<Image<'static>> = OnceLock::new();
#[cfg(any(target_os = "windows", target_os = "linux"))]
static BASE_COLOR_TRAY_ICON: OnceLock<Image<'static>> = OnceLock::new();
#[cfg(target_os = "macos")]
static MACOS_BASE_TRAY_ICON: OnceLock<Image<'static>> = OnceLock::new();
#[cfg(target_os = "macos")]
static MACOS_UNREAD_TRAY_ICON: OnceLock<Image<'static>> = OnceLock::new();

#[cfg(any(target_os = "macos", test))]
fn macos_dock_badge_label(state: UnreadBadgeState) -> Option<String> {
    if state.count > 99 {
        Some("99+".to_string())
    } else if state.count > 0 {
        Some(state.count.to_string())
    } else if state.has_unread {
        Some("•".to_string())
    } else {
        None
    }
}

#[cfg(any(target_os = "linux", test))]
fn linux_badge_count(state: UnreadBadgeState) -> Option<i64> {
    if state.count > 0 {
        Some(i64::from(state.count))
    } else {
        None
    }
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn blend_pixel(dst: &mut [u8], src: [u8; 4], coverage: f32) {
    let alpha = ((src[3] as f32 / 255.0) * coverage).clamp(0.0, 1.0);
    if alpha <= 0.0 {
        return;
    }
    let dst_a = dst[3] as f32 / 255.0;
    let out_a = alpha + dst_a * (1.0 - alpha);
    if out_a <= 0.0 {
        dst.copy_from_slice(&[0, 0, 0, 0]);
        return;
    }
    for channel in 0..3 {
        let s = src[channel] as f32 / 255.0;
        let d = dst[channel] as f32 / 255.0;
        let out = (s * alpha + d * dst_a * (1.0 - alpha)) / out_a;
        dst[channel] = (out * 255.0).round().clamp(0.0, 255.0) as u8;
    }
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn compose_unread_tray_rgba(base_rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = base_rgba.to_vec();
    if width == 0 || height == 0 || out.len() < (width as usize) * (height as usize) * 4 {
        return out;
    }
    let cx = (width as f32) - (width as f32 * 0.22).max(6.5);
    let cy = (height as f32 * 0.22).max(6.5);
    let dot_r = (width.min(height) as f32 * 0.16).max(4.5);
    let halo_r = dot_r + 1.5;

    for y in 0..height {
        for x in 0..width {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > halo_r + 0.75 {
                continue;
            }
            let idx = ((y * width + x) as usize) * 4;
            let pixel = &mut out[idx..idx + 4];
            let halo_cov = (halo_r + 0.5 - dist).clamp(0.0, 1.0);
            if halo_cov > 0.0 {
                blend_pixel(pixel, BADGE_HALO, halo_cov);
            }
            let dot_cov = (dot_r + 0.5 - dist).clamp(0.0, 1.0);
            if dot_cov > 0.0 {
                blend_pixel(pixel, BADGE_RED, dot_cov);
            }
        }
    }
    out
}

#[cfg(any(target_os = "macos", test))]
fn compose_macos_unread_template_rgba(base_rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = base_rgba.to_vec();
    if width == 0 || height == 0 || out.len() < (width as usize) * (height as usize) * 4 {
        return out;
    }
    let w = width as f32;
    let h = height as f32;
    let dim = w.min(h);
    // Calibrated for the 44x44 Retina template canvas (36x36 centered artwork):
    // top-right monochrome dot with an anti-aliased transparent alpha knockout moat.
    let cx = w * 0.785;
    let cy = h * 0.215;
    let dot_r = (dim * (4.6 / 44.0)).max(2.5);
    let knockout_r = (dim * (6.9 / 44.0)).max(dot_r + 1.5);

    for y in 0..height {
        for x in 0..width {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > knockout_r + 0.5 {
                continue;
            }
            let idx = ((y * width + x) as usize) * 4;
            let base_a = out[idx + 3] as f32 / 255.0;
            let knockout_cov = (knockout_r + 0.5 - dist).clamp(0.0, 1.0);
            let carved_a = base_a * (1.0 - knockout_cov);
            let dot_cov = (dot_r + 0.5 - dist).clamp(0.0, 1.0);
            let out_a = (carved_a + dot_cov * (1.0 - carved_a)).clamp(0.0, 1.0);
            out[idx] = 0;
            out[idx + 1] = 0;
            out[idx + 2] = 0;
            out[idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
    out
}

#[cfg(any(target_os = "windows", test))]
fn digit_5x7(digit: u32) -> &'static [u8; 7] {
    match digit {
        1 => &[0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        2 => &[0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        3 => &[0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
        4 => &[0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        5 => &[0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        6 => &[0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        7 => &[0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        8 => &[0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        _ => &[0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
    }
}

#[cfg(any(target_os = "windows", test))]
fn stamp_bitmap(rgba: &mut [u8], origin_x: usize, origin_y: usize, width: usize, rows: &[u8]) {
    for (row_idx, &bits) in rows.iter().enumerate() {
        let y = origin_y + row_idx;
        if y >= 16 {
            continue;
        }
        for col in 0..width {
            let x = origin_x + col;
            if x >= 16 {
                continue;
            }
            if (bits & (1 << (width - 1 - col))) != 0 {
                let idx = (y * 16 + x) * 4;
                rgba[idx..idx + 4].copy_from_slice(&BADGE_WHITE);
            }
        }
    }
}

#[cfg(any(target_os = "windows", test))]
fn render_windows_overlay_rgba(state: UnreadBadgeState) -> Option<Vec<u8>> {
    if !state.has_unread {
        return None;
    }
    let mut rgba = vec![0_u8; 16 * 16 * 4];
    let cx = 8.0_f32;
    let cy = 8.0_f32;
    let radius = if state.count > 0 { 7.5_f32 } else { 5.2_f32 };
    let border_r = (radius + 0.6).min(7.9);

    for y in 0..16_u32 {
        for x in 0..16_u32 {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > border_r + 0.5 {
                continue;
            }
            let idx = ((y * 16 + x) as usize) * 4;
            let pixel = &mut rgba[idx..idx + 4];
            let halo_cov = (border_r + 0.5 - dist).clamp(0.0, 1.0);
            if halo_cov > 0.0 {
                blend_pixel(pixel, BADGE_HALO, halo_cov * 0.55);
            }
            let fill_cov = (radius + 0.5 - dist).clamp(0.0, 1.0);
            if fill_cov > 0.0 {
                blend_pixel(pixel, BADGE_RED, fill_cov);
            }
        }
    }

    if state.count > 0 && state.count <= 9 {
        stamp_bitmap(&mut rgba, 5, 4, 5, digit_5x7(state.count));
    } else if state.count > 9 {
        // Crisp 4x6 "9" + 5x5 "+" fits cleanly inside a 16x16 circle at 100% DPI.
        let nine_4x6: [u8; 6] = [0b0110, 0b1001, 0b0111, 0b0001, 0b0010, 0b0100];
        let plus_5x5: [u8; 5] = [0b00100, 0b00100, 0b11111, 0b00100, 0b00100];
        stamp_bitmap(&mut rgba, 3, 5, 4, &nine_4x6);
        stamp_bitmap(&mut rgba, 8, 5, 5, &plus_5x5);
    }

    Some(rgba)
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn unread_color_tray_icon() -> &'static Image<'static> {
    UNREAD_COLOR_TRAY_ICON.get_or_init(|| {
        let base = Image::from_bytes(COLOR_TRAY_ICON_BYTES).expect("color tray icon");
        let rgba = compose_unread_tray_rgba(base.rgba(), base.width(), base.height());
        Image::new_owned(rgba, base.width(), base.height())
    })
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn base_color_tray_icon() -> &'static Image<'static> {
    BASE_COLOR_TRAY_ICON.get_or_init(|| {
        let base = Image::from_bytes(COLOR_TRAY_ICON_BYTES).expect("color tray icon");
        Image::new_owned(base.rgba().to_vec(), base.width(), base.height())
    })
}

#[cfg(target_os = "macos")]
fn macos_base_tray_icon() -> &'static Image<'static> {
    MACOS_BASE_TRAY_ICON.get_or_init(|| {
        let base = Image::from_bytes(MACOS_TEMPLATE_TRAY_ICON_BYTES).expect("macOS tray icon");
        Image::new_owned(base.rgba().to_vec(), base.width(), base.height())
    })
}

#[cfg(target_os = "macos")]
fn macos_unread_tray_icon() -> &'static Image<'static> {
    MACOS_UNREAD_TRAY_ICON.get_or_init(|| {
        let base = Image::from_bytes(MACOS_TEMPLATE_TRAY_ICON_BYTES).expect("macOS tray icon");
        let rgba = compose_macos_unread_template_rgba(base.rgba(), base.width(), base.height());
        Image::new_owned(rgba, base.width(), base.height())
    })
}

#[cfg(desktop)]
fn apply_tray_indicator(app: &AppHandle, show_unread: bool) {
    let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) else {
        return;
    };
    #[cfg(target_os = "macos")]
    {
        let icon = if show_unread {
            macos_unread_tray_icon().clone()
        } else {
            macos_base_tray_icon().clone()
        };
        let _ = tray.set_icon_templated(Some(icon));
    }
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        let icon = if show_unread {
            unread_color_tray_icon().clone()
        } else {
            base_color_tray_icon().clone()
        };
        let _ = tray.set_icon(Some(icon));
    }
}

#[cfg(desktop)]
fn apply_window_badge(window: &WebviewWindow, state: UnreadBadgeState) {
    #[cfg(target_os = "macos")]
    if window.set_badge_label(macos_dock_badge_label(state)).is_err() {
        crate::native_telemetry::report_notification_pipeline("badge", "error", None);
    }
    #[cfg(target_os = "windows")]
    {
        let icon = render_windows_overlay_rgba(state).map(|rgba| Image::new_owned(rgba, 16, 16));
        if window.set_overlay_icon(icon).is_err() {
            crate::native_telemetry::report_notification_pipeline("badge", "error", None);
        }
    }
    #[cfg(target_os = "linux")]
    if window.set_badge_count(linux_badge_count(state)).is_err() {
        crate::native_telemetry::report_notification_pipeline("badge", "error", None);
    }
}

#[cfg(desktop)]
fn apply_desktop_badge_locked(window: &WebviewWindow, state: UnreadBadgeState) {
    let mut cache = LAST_DESKTOP_BADGE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    cache.apply_with(
        state,
        |next| apply_window_badge(window, next),
        |show_unread| apply_tray_indicator(window.app_handle(), show_unread),
    );
}

#[cfg(desktop)]
async fn apply_desktop_badge(window: WebviewWindow, state: UnreadBadgeState) {
    // Run the lock-held update on the main thread so tray.set_icon (which blocks
    // on the main thread when called from worker threads) cannot deadlock with
    // clear_on_exit during RunEvent::Exit.
    let app = window.app_handle().clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    if app
        .run_on_main_thread(move || {
            apply_desktop_badge_locked(&window, state);
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.await;
    }
}

#[cfg(desktop)]
pub fn clear_on_exit(app: &AppHandle) {
    let mut cache = LAST_DESKTOP_BADGE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    cache.clear_on_exit_with(
        |clear| {
            if let Some(window) = app.get_webview_window("main") {
                apply_window_badge(&window, clear);
            }
        },
        |show_unread| apply_tray_indicator(app, show_unread),
    );
}

#[cfg(mobile)]
async fn apply_mobile_badge(app: &AppHandle, state: UnreadBadgeState) {
    use tauri_plugin_mobile_push::MobilePushExt;

    if let Err(error) = app
        .mobile_push()
        .set_badge_count(state.count, state.has_unread)
        .await
    {
        eprintln!("mobile unread badge sync unavailable: {error}");
        crate::native_telemetry::report_notification_pipeline("badge", "error", None);
    }
}

#[tauri::command]
pub async fn set_unread_badge(
    window: WebviewWindow,
    count: u32,
    has_unread: bool,
) -> Result<(), &'static str> {
    crate::native_command_guard::guard(&window)?;
    let normalized = UnreadBadgeState::normalize(count, has_unread);
    #[cfg(desktop)]
    {
        apply_desktop_badge(window, normalized).await;
        Ok(())
    }
    #[cfg(mobile)]
    {
        apply_mobile_badge(window.app_handle(), normalized).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_clamps_counts_and_implies_has_unread_when_positive() {
        assert_eq!(
            UnreadBadgeState::normalize(0, false),
            UnreadBadgeState {
                count: 0,
                has_unread: false,
            }
        );
        assert_eq!(
            UnreadBadgeState::normalize(0, true),
            UnreadBadgeState {
                count: 0,
                has_unread: true,
            }
        );
        assert_eq!(
            UnreadBadgeState::normalize(4, false),
            UnreadBadgeState {
                count: 4,
                has_unread: true,
            }
        );
        assert_eq!(
            UnreadBadgeState::normalize(u32::MAX, false),
            UnreadBadgeState {
                count: MAX_BADGE_COUNT,
                has_unread: true,
            }
        );
    }

    #[test]
    fn macos_dock_badge_label_maps_numbers_overflow_dot_and_clear() {
        assert_eq!(macos_dock_badge_label(UnreadBadgeState::normalize(0, false)), None);
        assert_eq!(
            macos_dock_badge_label(UnreadBadgeState::normalize(0, true)),
            Some("•".to_string())
        );
        assert_eq!(
            macos_dock_badge_label(UnreadBadgeState::normalize(1, true)),
            Some("1".to_string())
        );
        assert_eq!(
            macos_dock_badge_label(UnreadBadgeState::normalize(99, true)),
            Some("99".to_string())
        );
        assert_eq!(
            macos_dock_badge_label(UnreadBadgeState::normalize(100, true)),
            Some("99+".to_string())
        );
    }

    #[test]
    fn linux_badge_count_sets_numeric_only_and_clears_on_zero() {
        assert_eq!(linux_badge_count(UnreadBadgeState::normalize(0, false)), None);
        assert_eq!(linux_badge_count(UnreadBadgeState::normalize(0, true)), None);
        assert_eq!(linux_badge_count(UnreadBadgeState::normalize(7, true)), Some(7));
    }

    #[test]
    fn windows_overlay_renders_dot_digits_and_nine_plus_on_16x16_rgba() {
        assert!(render_windows_overlay_rgba(UnreadBadgeState::normalize(0, false)).is_none());

        let dot = render_windows_overlay_rgba(UnreadBadgeState::normalize(0, true)).unwrap();
        assert_eq!(dot.len(), 16 * 16 * 4);
        // Center pixel is solid crimson; no white glyph pixels on dot-only overlay.
        let center = (8 * 16 + 8) * 4;
        assert_eq!(&dot[center..center + 4], &BADGE_RED);
        assert!(!dot.chunks_exact(4).any(|px| px == BADGE_WHITE));

        for digit in 1..=9 {
            let img = render_windows_overlay_rgba(UnreadBadgeState::normalize(digit, true)).unwrap();
            assert_eq!(img.len(), 16 * 16 * 4);
            assert!(
                img.chunks_exact(4).any(|px| px == BADGE_WHITE),
                "digit {digit} must render crisp white pixels"
            );
        }

        let nine_plus = render_windows_overlay_rgba(UnreadBadgeState::normalize(12, true)).unwrap();
        let nine = render_windows_overlay_rgba(UnreadBadgeState::normalize(9, true)).unwrap();
        assert_ne!(nine_plus, nine);
        assert!(nine_plus.chunks_exact(4).any(|px| px == BADGE_WHITE));
    }

    #[cfg(desktop)]
    #[test]
    fn unread_tray_icon_composites_red_dot_onto_embedded_color_tray_png() {
        let base = Image::from_bytes(COLOR_TRAY_ICON_BYTES).unwrap();
        let composed = compose_unread_tray_rgba(base.rgba(), base.width(), base.height());
        assert_eq!(composed.len(), base.rgba().len());
        assert_ne!(composed.as_slice(), base.rgba());
        assert!(composed
            .chunks_exact(4)
            .any(|px| px[0] >= 220 && px[1] <= 80 && px[2] <= 85 && px[3] == 255));
    }

    #[cfg(desktop)]
    #[test]
    fn macos_unread_template_adds_monochrome_dot_and_alpha_knockout_moat() {
        let base = Image::from_bytes(MACOS_TEMPLATE_TRAY_ICON_BYTES).unwrap();
        assert_eq!((base.width(), base.height()), (44, 44));
        let width = base.width();
        let height = base.height();
        let composed = compose_macos_unread_template_rgba(base.rgba(), width, height);
        assert_eq!(composed.len(), base.rgba().len());
        assert_ne!(composed.as_slice(), base.rgba());

        for px in composed.chunks_exact(4) {
            if px[3] > 0 {
                assert_eq!(&px[..3], &[0, 0, 0], "template icon must remain monochrome");
            }
        }

        let center_idx = ((9 * width + 34) as usize) * 4;
        assert_eq!(&composed[center_idx..center_idx + 4], &[0, 0, 0, 255]);

        let mut solid_dot_pixels = 0_u32;
        let mut carved_moat_pixels = 0_u32;
        for y in 0..height {
            for x in 0..width {
                let idx = ((y * width + x) as usize) * 4;
                let base_px = &base.rgba()[idx..idx + 4];
                let comp_px = &composed[idx..idx + 4];

                if x == 0 || x == width - 1 || y == 0 || y == height - 1 {
                    assert_eq!(comp_px[3], 0, "canvas edges must remain clear");
                }
                if (29..=40).contains(&x) && (4..=15).contains(&y) && comp_px[3] == 255 {
                    solid_dot_pixels += 1;
                }
                if base_px[3] >= 200 && comp_px[3] == 0 {
                    carved_moat_pixels += 1;
                }
                if ((24..=29).contains(&x) && (15..=20).contains(&y)) || y >= 22 {
                    assert_eq!(
                        comp_px, base_px,
                        "right eye and lower silhouette must remain untouched at ({x}, {y})"
                    );
                }
            }
        }

        assert!(solid_dot_pixels >= 40, "expected solid top-right unread dot");
        assert!(
            carved_moat_pixels >= 10,
            "expected transparent alpha knockout moat carved into top-right shoulder"
        );
    }

    #[cfg(desktop)]
    #[test]
    fn desktop_badge_cache_serializes_updates_and_suppresses_post_exit_writes() {
        let cache = std::sync::Arc::new(Mutex::new(DesktopBadgeCache::default()));
        let applied_windows = std::sync::Arc::new(Mutex::new(Vec::<UnreadBadgeState>::new()));
        let applied_trays = std::sync::Arc::new(Mutex::new(Vec::<bool>::new()));

        let mut handles = Vec::new();
        for count in [3_u32, 0, 5, 5, 0] {
            let cache = std::sync::Arc::clone(&cache);
            let applied_windows = std::sync::Arc::clone(&applied_windows);
            let applied_trays = std::sync::Arc::clone(&applied_trays);
            handles.push(std::thread::spawn(move || {
                let state = UnreadBadgeState::normalize(count, count > 0);
                let mut guard = cache.lock().unwrap();
                guard.apply_with(
                    state,
                    |next| applied_windows.lock().unwrap().push(next),
                    |show_unread| applied_trays.lock().unwrap().push(show_unread),
                );
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        // Because the mutex is held across apply_window and apply_tray, the final
        // OS-applied window state always matches the cached state.
        let final_cached = cache.lock().unwrap().last;
        let last_applied = applied_windows.lock().unwrap().last().copied();
        assert_eq!(last_applied, final_cached);

        // Set unread, then clear_on_exit clears both window and tray and blocks late updates.
        {
            let mut guard = cache.lock().unwrap();
            let unread = UnreadBadgeState::normalize(2, true);
            guard.apply_with(
                unread,
                |next| applied_windows.lock().unwrap().push(next),
                |show_unread| applied_trays.lock().unwrap().push(show_unread),
            );
            assert!(guard.clear_on_exit_with(
                |next| applied_windows.lock().unwrap().push(next),
                |show_unread| applied_trays.lock().unwrap().push(show_unread),
            ));
            assert_eq!(guard.last, Some(UnreadBadgeState::default()));
            assert_eq!(
                applied_windows.lock().unwrap().last().copied(),
                Some(UnreadBadgeState::default())
            );
            assert_eq!(applied_trays.lock().unwrap().last().copied(), Some(false));

            // Subsequent clear_on_exit and late badge updates are no-ops after exit.
            assert!(!guard.clear_on_exit_with(|_| panic!("unexpected"), |_| panic!("unexpected")));
            assert!(!guard.apply_with(
                UnreadBadgeState::normalize(4, true),
                |_| panic!("unexpected post-exit window badge"),
                |_| panic!("unexpected post-exit tray indicator"),
            ));
        }
    }

    #[test]
    fn permissions_and_registration_cover_desktop_and_mobile() {
        let desktop_perms = include_str!("../permissions/desktop-commands.toml");
        let mobile_perms = include_str!("../permissions/mobile-system-notification.toml");
        let lib_source = include_str!("lib.rs");
        assert!(desktop_perms.contains("\"set_unread_badge\""));
        assert!(mobile_perms.contains("\"set_unread_badge\""));
        assert_eq!(
            lib_source.matches("unread_badge::set_unread_badge").count(),
            2
        );
    }
}
