use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position,
    Size, WebviewWindow,
};

const WINDOW_STATE_VERSION: u32 = 1;
const WINDOW_STATE_FILENAME: &str = "window-state.json";
const SAVE_DEBOUNCE: Duration = Duration::from_millis(500);
const RESTORE_MAXIMIZE_SETTLE_WINDOW: Duration = Duration::from_millis(1500);
const DEFAULT_WIDTH: u32 = 1200;
const DEFAULT_HEIGHT: u32 = 800;
const DEFAULT_MIN_WIDTH: u32 = 800;
const DEFAULT_MIN_HEIGHT: u32 = 600;
const MAX_STATE_FILE_BYTES: u64 = 16 * 1024;
const MIN_VISIBLE_LOGICAL_WIDTH: f64 = 120.0;
const MIN_VISIBLE_LOGICAL_HEIGHT: f64 = 80.0;
/// Windows uses true physical virtual-desktop pixels (`GetMonitorInfoW`/`SetWindowPos`);
/// macOS and Linux (`tao`) scale each monitor/window over global logical points, so we
/// normalize monitor work areas and window positions into unified global logical points.
const USE_PHYSICAL_COORDS: bool = cfg!(windows);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedWindowState {
    pub version: u32,
    pub x: i32,
    pub y: i32,
    pub has_position: bool,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub primary: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RestorePlan {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
    pub target_scale_factor: f64,
    pub maximized: bool,
}

impl RestorePlan {
    fn window_position(&self, physical_coords: bool) -> Option<Position> {
        let (x, y) = self.position?;
        Some(if physical_coords {
            Position::Physical(PhysicalPosition::new(x, y))
        } else {
            Position::Logical(LogicalPosition::new(f64::from(x), f64::from(y)))
        })
    }

    fn window_size(&self, physical_coords: bool) -> Size {
        if physical_coords {
            let scale = safe_scale(self.target_scale_factor);
            let phys_w = ((self.width as f64) * scale).round().max(1.0) as u32;
            let phys_h = ((self.height as f64) * scale).round().max(1.0) as u32;
            Size::Physical(PhysicalSize::new(phys_w, phys_h))
        } else {
            Size::Logical(LogicalSize::new(
                f64::from(self.width),
                f64::from(self.height),
            ))
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ObservedWindowSnapshot {
    visible: bool,
    position: Option<(i32, i32)>,
    width: u32,
    height: u32,
    maximized: bool,
    minimized: bool,
    fullscreen: bool,
}

#[derive(Default)]
struct WindowStateTracker {
    path: Option<PathBuf>,
    current: Option<SavedWindowState>,
    dirty: bool,
    generation: u64,
    awaiting_restore_maximize: bool,
    restore_maximize_deadline: Option<Instant>,
}

impl WindowStateTracker {
    fn seed(&mut self, state: SavedWindowState) {
        self.current = Some(state);
        self.dirty = false;
        self.awaiting_restore_maximize = state.maximized;
        self.restore_maximize_deadline = None;
    }

    fn note_shown(&mut self, now: Instant) {
        if self.awaiting_restore_maximize && self.restore_maximize_deadline.is_none() {
            self.restore_maximize_deadline = Some(now + RESTORE_MAXIMIZE_SETTLE_WINDOW);
        }
    }

    fn record(
        &mut self,
        snapshot: ObservedWindowSnapshot,
        wayland: bool,
        now: Instant,
    ) -> Option<u64> {
        if !snapshot.visible || snapshot.minimized || snapshot.fullscreen {
            return None;
        }
        if !snapshot.maximized && (snapshot.width == 0 || snapshot.height == 0) {
            return None;
        }
        if self.awaiting_restore_maximize {
            if snapshot.maximized {
                self.awaiting_restore_maximize = false;
                self.restore_maximize_deadline = None;
            } else {
                match self.restore_maximize_deadline {
                    None => {
                        self.restore_maximize_deadline =
                            Some(now + RESTORE_MAXIMIZE_SETTLE_WINDOW);
                        return None;
                    }
                    Some(deadline) if now < deadline => return None,
                    Some(_) => {
                        self.awaiting_restore_maximize = false;
                        self.restore_maximize_deadline = None;
                    }
                }
            }
        }
        let next = if snapshot.maximized {
            match self.current {
                Some(prev) => SavedWindowState {
                    maximized: true,
                    ..prev
                },
                None => SavedWindowState {
                    version: WINDOW_STATE_VERSION,
                    x: 0,
                    y: 0,
                    has_position: false,
                    width: DEFAULT_WIDTH,
                    height: DEFAULT_HEIGHT,
                    maximized: true,
                },
            }
        } else {
            let (x, y, has_position) = if wayland {
                (0, 0, false)
            } else if let Some((px, py)) = snapshot.position {
                (px, py, true)
            } else {
                (0, 0, false)
            };
            SavedWindowState {
                version: WINDOW_STATE_VERSION,
                x,
                y,
                has_position,
                width: snapshot.width.max(DEFAULT_MIN_WIDTH),
                height: snapshot.height.max(DEFAULT_MIN_HEIGHT),
                maximized: false,
            }
        };

        if self.current == Some(next) {
            return None;
        }
        self.current = Some(next);
        self.dirty = true;
        self.generation = self.generation.wrapping_add(1);
        Some(self.generation)
    }

    fn take_flush_if(
        &mut self,
        expected_generation: Option<u64>,
    ) -> Option<(PathBuf, SavedWindowState)> {
        if !self.dirty {
            return None;
        }
        if let Some(expected) = expected_generation {
            if self.generation != expected {
                return None;
            }
        }
        let path = self.path.clone()?;
        let state = self.current?;
        self.dirty = false;
        Some((path, state))
    }
}

static TRACKER: Mutex<WindowStateTracker> = Mutex::new(WindowStateTracker {
    path: None,
    current: None,
    dirty: false,
    generation: 0,
    awaiting_restore_maximize: false,
    restore_maximize_deadline: None,
});
static RESTORING: AtomicBool = AtomicBool::new(false);
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct RestoreGuard;

impl RestoreGuard {
    fn enter() -> Self {
        RESTORING.store(true, Ordering::Release);
        Self
    }
}

impl Drop for RestoreGuard {
    fn drop(&mut self) {
        RESTORING.store(false, Ordering::Release);
    }
}

fn is_wayland_session() -> bool {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty()) {
            return true;
        }
        std::env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

fn safe_scale(scale_factor: f64) -> f64 {
    if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    }
}

fn normalize_monitor_work_area(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
    primary: bool,
    physical_coords: bool,
) -> MonitorWorkArea {
    let scale = safe_scale(scale_factor);
    if physical_coords {
        MonitorWorkArea {
            x,
            y,
            width,
            height,
            scale_factor: scale,
            primary,
        }
    } else {
        MonitorWorkArea {
            x: (f64::from(x) / scale).round() as i32,
            y: (f64::from(y) / scale).round() as i32,
            width: if width == 0 {
                0
            } else {
                (f64::from(width) / scale).round().max(1.0) as u32
            },
            height: if height == 0 {
                0
            } else {
                (f64::from(height) / scale).round().max(1.0) as u32
            },
            scale_factor: 1.0,
            primary,
        }
    }
}

fn normalize_window_position(
    x: i32,
    y: i32,
    scale_factor: f64,
    physical_coords: bool,
) -> (i32, i32) {
    if physical_coords {
        (x, y)
    } else {
        let scale = safe_scale(scale_factor);
        (
            (f64::from(x) / scale).round() as i32,
            (f64::from(y) / scale).round() as i32,
        )
    }
}

fn clamp_logical_size(
    width: u32,
    height: u32,
    min_width: u32,
    min_height: u32,
    monitor: &MonitorWorkArea,
) -> (u32, u32) {
    let scale = safe_scale(monitor.scale_factor);
    let max_w = ((monitor.width as f64) / scale).floor().max(1.0) as u32;
    let max_h = ((monitor.height as f64) / scale).floor().max(1.0) as u32;
    let eff_min_w = min_width.min(max_w);
    let eff_min_h = min_height.min(max_h);
    (
        width.clamp(eff_min_w, max_w),
        height.clamp(eff_min_h, max_h),
    )
}

fn center_on_monitor(
    logical_width: u32,
    logical_height: u32,
    monitor: &MonitorWorkArea,
) -> (i32, i32) {
    let scale = safe_scale(monitor.scale_factor);
    let span_w = ((logical_width as f64) * scale).round().max(1.0) as i64;
    let span_h = ((logical_height as f64) * scale).round().max(1.0) as i64;
    let area_w = i64::from(monitor.width);
    let area_h = i64::from(monitor.height);
    let cx = i64::from(monitor.x) + ((area_w - span_w).max(0) / 2);
    let cy = i64::from(monitor.y) + ((area_h - span_h).max(0) / 2);
    (
        cx.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        cy.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
    )
}

pub(crate) fn resolve_restore_plan(
    saved: SavedWindowState,
    monitors: &[MonitorWorkArea],
    min_width: u32,
    min_height: u32,
) -> Option<RestorePlan> {
    if saved.version != WINDOW_STATE_VERSION
        || saved.width == 0
        || saved.height == 0
        || monitors.is_empty()
    {
        return None;
    }

    let primary = monitors
        .iter()
        .find(|monitor| monitor.primary)
        .unwrap_or(&monitors[0]);

    if !saved.has_position {
        let (width, height) =
            clamp_logical_size(saved.width, saved.height, min_width, min_height, primary);
        return Some(RestorePlan {
            width,
            height,
            position: None,
            target_scale_factor: safe_scale(primary.scale_factor),
            maximized: saved.maximized,
        });
    }

    let mut best: Option<(&MonitorWorkArea, i128)> = None;
    for monitor in monitors {
        if monitor.width == 0 || monitor.height == 0 {
            continue;
        }
        let scale = safe_scale(monitor.scale_factor);
        let span_w = ((saved.width as f64) * scale).round().max(1.0) as i64;
        let span_h = ((saved.height as f64) * scale).round().max(1.0) as i64;
        let win_left = i64::from(saved.x);
        let win_top = i64::from(saved.y);
        let win_right = win_left.saturating_add(span_w);
        let win_bottom = win_top.saturating_add(span_h);

        let mon_left = i64::from(monitor.x);
        let mon_top = i64::from(monitor.y);
        let mon_right = mon_left.saturating_add(i64::from(monitor.width));
        let mon_bottom = mon_top.saturating_add(i64::from(monitor.height));

        let ix = (win_right.min(mon_right) - win_left.max(mon_left)).max(0);
        let iy = (win_bottom.min(mon_bottom) - win_top.max(mon_top)).max(0);
        let min_vis_w =
            ((MIN_VISIBLE_LOGICAL_WIDTH * scale).round() as i64).min((span_w / 2).max(1));
        let min_vis_h =
            ((MIN_VISIBLE_LOGICAL_HEIGHT * scale).round() as i64).min((span_h / 2).max(1));

        if ix >= min_vis_w && iy >= min_vis_h {
            let area = i128::from(ix) * i128::from(iy);
            if best.is_none_or(|(_, best_area)| area > best_area) {
                best = Some((monitor, area));
            }
        }
    }

    if let Some((target, _)) = best {
        let (width, height) =
            clamp_logical_size(saved.width, saved.height, min_width, min_height, target);
        let scale = safe_scale(target.scale_factor);
        let span_w = ((width as f64) * scale).round().max(1.0) as i64;
        let span_h = ((height as f64) * scale).round().max(1.0) as i64;
        let min_x = i64::from(target.x);
        let min_y = i64::from(target.y);
        let max_x = (min_x + i64::from(target.width) - span_w).max(min_x);
        let max_y = (min_y + i64::from(target.height) - span_h).max(min_y);
        let clamped_x = i64::from(saved.x).clamp(min_x, max_x) as i32;
        let clamped_y = i64::from(saved.y).clamp(min_y, max_y) as i32;
        return Some(RestorePlan {
            width,
            height,
            position: Some((clamped_x, clamped_y)),
            target_scale_factor: scale,
            maximized: saved.maximized,
        });
    }

    let (width, height) =
        clamp_logical_size(saved.width, saved.height, min_width, min_height, primary);
    let centered = center_on_monitor(width, height, primary);
    Some(RestorePlan {
        width,
        height,
        position: Some(centered),
        target_scale_factor: safe_scale(primary.scale_factor),
        maximized: saved.maximized,
    })
}

fn load_state_from_path(path: &Path) -> Option<SavedWindowState> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_STATE_FILE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let state: SavedWindowState = serde_json::from_slice(&bytes).ok()?;
    if state.version != WINDOW_STATE_VERSION || state.width == 0 || state.height == 0 {
        return None;
    }
    Some(state)
}

fn write_file_secure(path: &Path, bytes: &[u8], create_new: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut options = fs::OpenOptions::new();
        options.write(true).mode(0o600);
        if create_new {
            options.create_new(true);
        } else {
            options.create(true).truncate(true);
        }
        let mut file = options.open(path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
    }
    #[cfg(not(unix))]
    {
        let _ = create_new;
        fs::write(path, bytes)
    }
}

fn write_state_atomic(path: &Path, state: &SavedWindowState) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec(state)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(
        "{WINDOW_STATE_FILENAME}.tmp.{}.{seq}",
        std::process::id()
    ));

    write_file_secure(&tmp, &bytes, true)?;
    if fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    let _ = fs::remove_file(&tmp);
    write_file_secure(path, &bytes, false)
}

fn collect_monitors(window: &WebviewWindow) -> Vec<MonitorWorkArea> {
    let primary = window.primary_monitor().ok().flatten();
    let primary_key = primary.as_ref().map(|m| (*m.position(), *m.size()));
    let mut monitors: Vec<MonitorWorkArea> = window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|monitor| {
            let area = monitor.work_area();
            let is_primary = primary_key
                .is_some_and(|(pos, size)| *monitor.position() == pos && *monitor.size() == size);
            normalize_monitor_work_area(
                area.position.x,
                area.position.y,
                area.size.width,
                area.size.height,
                monitor.scale_factor(),
                is_primary,
                USE_PHYSICAL_COORDS,
            )
        })
        .collect();
    if monitors.is_empty() {
        if let Some(monitor) = primary {
            let area = monitor.work_area();
            monitors.push(normalize_monitor_work_area(
                area.position.x,
                area.position.y,
                area.size.width,
                area.size.height,
                monitor.scale_factor(),
                true,
                USE_PHYSICAL_COORDS,
            ));
        }
    }
    monitors
}

fn snapshot_window(window: &tauri::Window) -> Option<ObservedWindowSnapshot> {
    if !window.is_visible().unwrap_or(false) {
        return None;
    }
    let minimized = window.is_minimized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    let scale = safe_scale(window.scale_factor().unwrap_or(1.0));
    let inner = window.inner_size().ok()?;
    let logical_w = ((inner.width as f64) / scale).round().max(0.0) as u32;
    let logical_h = ((inner.height as f64) / scale).round().max(0.0) as u32;
    let position = window
        .outer_position()
        .ok()
        .map(|pos| normalize_window_position(pos.x, pos.y, scale, USE_PHYSICAL_COORDS));
    Some(ObservedWindowSnapshot {
        visible: true,
        position,
        width: logical_w,
        height: logical_h,
        maximized,
        minimized,
        fullscreen,
    })
}

fn configured_min_size(app: &AppHandle) -> (u32, u32) {
    app.config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .map(|w| {
            let min_w = w
                .min_width
                .filter(|v| v.is_finite() && *v >= 1.0)
                .map(|v| v.round() as u32)
                .unwrap_or(DEFAULT_MIN_WIDTH);
            let min_h = w
                .min_height
                .filter(|v| v.is_finite() && *v >= 1.0)
                .map(|v| v.round() as u32)
                .unwrap_or(DEFAULT_MIN_HEIGHT);
            (min_w, min_h)
        })
        .unwrap_or((DEFAULT_MIN_WIDTH, DEFAULT_MIN_HEIGHT))
}

pub fn init(app: &AppHandle) {
    let path = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join(WINDOW_STATE_FILENAME));
    let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
    tracker.path = path;
}

/// Applies validated persisted bounds to `"main"` before the window is shown.
/// Returns `true` when saved state was found and applied.
pub fn restore_main_window(window: &WebviewWindow) -> bool {
    let path = {
        let tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
        tracker.path.clone()
    };
    let Some(path) = path else {
        return false;
    };
    let Some(saved) = load_state_from_path(&path) else {
        return false;
    };
    let monitors = collect_monitors(window);
    let (min_w, min_h) = configured_min_size(window.app_handle());
    let Some(plan) = resolve_restore_plan(saved, &monitors, min_w, min_h) else {
        return false;
    };

    let _guard = RestoreGuard::enter();
    let wayland = is_wayland_session();
    if !wayland {
        if let Some(pos) = plan.window_position(USE_PHYSICAL_COORDS) {
            let _ = window.set_position(pos);
        }
    }
    let _ = window.set_size(plan.window_size(USE_PHYSICAL_COORDS));
    if plan.maximized {
        let _ = window.maximize();
    }

    let seeded = SavedWindowState {
        version: WINDOW_STATE_VERSION,
        x: plan.position.map_or(0, |(x, _)| x),
        y: plan.position.map_or(0, |(_, y)| y),
        has_position: !wayland && plan.position.is_some(),
        width: plan.width,
        height: plan.height,
        maximized: plan.maximized,
    };
    let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
    tracker.seed(seeded);
    true
}

/// Marks `"main"` as shown so any pending restored maximize state has a bounded
/// settle window before non-maximized events can overwrite `maximized: true`.
pub fn note_main_shown() {
    let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
    tracker.note_shown(Instant::now());
}

pub fn observe_window(window: &tauri::Window) {
    if RESTORING.load(Ordering::Acquire) {
        return;
    }
    let Some(snapshot) = snapshot_window(window) else {
        return;
    };
    let wayland = is_wayland_session();
    let generation = {
        let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
        tracker.record(snapshot, wayland, Instant::now())
    };
    if let Some(target_gen) = generation {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SAVE_DEBOUNCE).await;
            let pending = {
                let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
                tracker.take_flush_if(Some(target_gen))
            };
            if let Some((path, state)) = pending {
                let _ = write_state_atomic(&path, &state);
            }
        });
    }
}

pub fn flush_window(window: &tauri::Window) {
    if !RESTORING.load(Ordering::Acquire) {
        if let Some(snapshot) = snapshot_window(window) {
            let wayland = is_wayland_session();
            let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
            let _ = tracker.record(snapshot, wayland, Instant::now());
        }
    }
    flush_on_exit();
}

pub fn flush_on_exit() {
    let pending = {
        let mut tracker = TRACKER.lock().unwrap_or_else(|error| error.into_inner());
        tracker.take_flush_if(None)
    };
    if let Some((path, state)) = pending {
        let _ = write_state_atomic(&path, &state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn macos_linux_mixed_dpi_monitors() -> Vec<MonitorWorkArea> {
        vec![
            // Primary: Retina 2x display, raw tao work_area = (0, 50, 2880, 1750) -> logical (0, 25, 1440, 875)
            normalize_monitor_work_area(0, 50, 2880, 1750, 2.0, true, false),
            // Secondary: External 1080p 1x display at logical x=1440 (raw 1440..3360 overlaps primary raw 0..2880)
            normalize_monitor_work_area(1440, 0, 1920, 1080, 1.0, false, false),
        ]
    }

    fn windows_mixed_dpi_monitors() -> Vec<MonitorWorkArea> {
        vec![
            // Primary: 150% (1.5x) 2880x1740 physical work area
            normalize_monitor_work_area(0, 0, 2880, 1740, 1.5, true, true),
            // Secondary: 100% (1.0x) 1920x1040 physical work area to the right
            normalize_monitor_work_area(2880, 0, 1920, 1040, 1.0, false, true),
        ]
    }

    #[test]
    fn macos_linux_mixed_dpi_selects_secondary_in_unified_logical_coords() {
        let monitors = macos_linux_mixed_dpi_monitors();
        assert_eq!(normalize_window_position(200, 100, 2.0, false), (100, 50));
        let saved = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 1500,
            y: 80,
            has_position: true,
            width: 1200,
            height: 800,
            maximized: false,
        };
        let plan = resolve_restore_plan(saved, &monitors, 800, 600).unwrap();
        assert_eq!(plan.width, 1200);
        assert_eq!(plan.height, 800);
        assert_eq!(plan.position, Some((1500, 80)));
        assert_eq!(
            plan.window_position(false),
            Some(Position::Logical(LogicalPosition::new(1500.0, 80.0)))
        );
        assert_eq!(
            plan.window_size(false),
            Size::Logical(LogicalSize::new(1200.0, 800.0))
        );
    }

    #[test]
    fn windows_mixed_dpi_restores_physical_position_and_target_scale_size() {
        let monitors = windows_mixed_dpi_monitors();
        let saved = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 3000,
            y: 80,
            has_position: true,
            width: 1200,
            height: 800,
            maximized: false,
        };
        let plan = resolve_restore_plan(saved, &monitors, 800, 600).unwrap();
        assert_eq!(plan.target_scale_factor, 1.0);
        assert_eq!(
            plan.window_position(true),
            Some(Position::Physical(PhysicalPosition::new(3000, 80)))
        );
        assert_eq!(
            plan.window_size(true),
            Size::Physical(PhysicalSize::new(1200, 800))
        );
    }

    #[test]
    fn falls_back_and_centers_on_primary_when_secondary_monitor_disconnected() {
        let primary_only = vec![windows_mixed_dpi_monitors()[0]];
        let saved = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 3100,
            y: 100,
            has_position: true,
            width: 1100,
            height: 700,
            maximized: true,
        };
        let plan = resolve_restore_plan(saved, &primary_only, 800, 600).unwrap();
        // Primary 2880x1740 @ 1.5x -> phys 1650x1050 -> center (615, 345)
        assert_eq!(plan.width, 1100);
        assert_eq!(plan.height, 700);
        assert_eq!(plan.position, Some((615, 345)));
        assert_eq!(
            plan.window_size(true),
            Size::Physical(PhysicalSize::new(1650, 1050))
        );
        assert!(plan.maximized);
    }

    #[test]
    fn clamps_off_top_titlebar_min_max_and_wayland_without_position() {
        let monitors = macos_linux_mixed_dpi_monitors();
        let off_top = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 100,
            y: -20,
            has_position: true,
            width: 500,
            height: 400,
            maximized: false,
        };
        let plan = resolve_restore_plan(off_top, &monitors, 800, 600).unwrap();
        assert_eq!((plan.width, plan.height, plan.position), (800, 600, Some((100, 25))));

        let oversized = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 1500,
            y: 10,
            has_position: true,
            width: 2400,
            height: 1500,
            maximized: false,
        };
        let plan = resolve_restore_plan(oversized, &monitors, 800, 600).unwrap();
        assert_eq!((plan.width, plan.height, plan.position), (1920, 1080, Some((1440, 0))));

        let wayland = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 0,
            y: 0,
            has_position: false,
            width: 1300,
            height: 820,
            maximized: true,
        };
        let plan = resolve_restore_plan(wayland, &monitors, 800, 600).unwrap();
        assert_eq!((plan.width, plan.height, plan.position, plan.maximized), (1300, 820, None, true));
    }

    #[test]
    fn tracker_ignores_hidden_minimized_fullscreen_and_protects_restore_maximize_settle() {
        let t0 = Instant::now();
        let mut tracker = WindowStateTracker::default();
        let seeded = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 120,
            y: 90,
            has_position: true,
            width: 1180,
            height: 760,
            maximized: true,
        };
        tracker.seed(seeded);

        let normal = ObservedWindowSnapshot {
            visible: true,
            position: Some((140, 100)),
            width: 1100,
            height: 720,
            maximized: false,
            minimized: false,
            fullscreen: false,
        };

        // Hidden window events (pre-show or hidden to tray) are always ignored.
        assert_eq!(
            tracker.record(ObservedWindowSnapshot { visible: false, ..normal }, false, t0),
            None
        );
        assert!(!tracker.dirty);
        assert_eq!(tracker.current, Some(seeded));

        // Pre-settle non-maximized visible events after show do not clobber maximized=true.
        tracker.note_shown(t0);
        assert_eq!(tracker.record(normal, false, t0 + Duration::from_millis(200)), None);
        assert_eq!(tracker.current, Some(seeded));
        assert!(!tracker.dirty);

        // Once maximized=true arrives, settle completes and subsequent un-maximize records cleanly.
        assert_eq!(
            tracker.record(
                ObservedWindowSnapshot { maximized: true, ..normal },
                false,
                t0 + Duration::from_millis(300),
            ),
            None
        );
        assert_eq!(tracker.record(normal, false, t0 + Duration::from_millis(400)), Some(1));
        assert!(!tracker.current.unwrap().maximized);

        // Minimized, fullscreen, and 0x0 snapshots are ignored; maximize preserves normal bounds.
        for ignored in [
            ObservedWindowSnapshot { minimized: true, width: 0, height: 0, ..normal },
            ObservedWindowSnapshot { fullscreen: true, width: 2880, height: 1800, ..normal },
            ObservedWindowSnapshot { width: 0, height: 0, ..normal },
        ] {
            assert_eq!(tracker.record(ignored, false, t0 + Duration::from_secs(2)), None);
        }
        assert_eq!(
            tracker.record(
                ObservedWindowSnapshot { position: Some((0, 0)), width: 1920, height: 1080, maximized: true, ..normal },
                false,
                t0 + Duration::from_secs(2),
            ),
            Some(2)
        );
        assert_eq!(tracker.current.unwrap().x, 140);
        assert_eq!(tracker.current.unwrap().width, 1100);
        assert!(tracker.current.unwrap().maximized);

        // Settle deadline expiry also allows normal un-maximize recording if OS never emitted maximized=true.
        tracker.seed(seeded);
        tracker.note_shown(t0);
        assert_eq!(tracker.record(normal, true, t0 + Duration::from_secs(2)), Some(3));
        assert!(!tracker.current.unwrap().has_position);
        assert!(!tracker.current.unwrap().maximized);
    }

    #[test]
    fn atomic_persistence_enforces_mode_0600_and_recovers_from_corrupt_json() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(WINDOW_STATE_FILENAME);
        let saved = SavedWindowState {
            version: WINDOW_STATE_VERSION,
            x: 240,
            y: 120,
            has_position: true,
            width: 1280,
            height: 840,
            maximized: false,
        };
        write_state_atomic(&path, &saved).unwrap();
        assert_eq!(load_state_from_path(&path), Some(saved));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            // Direct fallback helper also enforces 0o600 even on an existing 0o644 file.
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
            write_file_secure(&path, &serde_json::to_vec(&saved).unwrap(), false).unwrap();
            let fallback_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(fallback_mode, 0o600);
        }

        fs::write(&path, b"{not valid json").unwrap();
        assert_eq!(load_state_from_path(&path), None);
        fs::write(&path, serde_json::to_vec(&SavedWindowState { version: 99, ..saved }).unwrap()).unwrap();
        assert_eq!(load_state_from_path(&path), None);
    }
}
