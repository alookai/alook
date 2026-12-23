#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EnvironmentChoice {
    Prebuilt,
    Default,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Waiting,
    Building,
    Ready,
    Cancelled,
}

pub(crate) struct CreationGate {
    enabled: bool,
    setup_ready: bool,
    environment: Option<EnvironmentChoice>,
    phase: Phase,
    placeholder: bool,
    placeholder_issued: bool,
    default_retry: bool,
}

impl CreationGate {
    pub(crate) const fn new(enabled: bool) -> Self {
        Self {
            enabled,
            setup_ready: false,
            environment: None,
            phase: Phase::Waiting,
            placeholder: false,
            placeholder_issued: false,
            default_retry: false,
        }
    }

    pub(crate) fn accepts_environment(&self) -> bool {
        self.enabled && self.phase == Phase::Waiting && self.environment.is_none()
    }

    pub(crate) fn environment_ready(
        &mut self,
        choice: EnvironmentChoice,
    ) -> Option<EnvironmentChoice> {
        if !self.accepts_environment() {
            return None;
        }
        self.environment = Some(choice);
        self.claim()
    }

    pub(crate) fn setup_ready(&mut self) -> Option<EnvironmentChoice> {
        self.setup_ready = true;
        self.claim()
    }

    fn claim(&mut self) -> Option<EnvironmentChoice> {
        if !self.enabled || !self.setup_ready || self.phase != Phase::Waiting {
            return None;
        }
        let choice = self.environment?;
        self.phase = Phase::Building;
        Some(choice)
    }

    pub(crate) fn building(&self) -> bool {
        self.phase == Phase::Building
    }

    pub(crate) fn permit_placeholder(&mut self) {
        if self.building() && !self.placeholder_issued {
            self.placeholder_issued = true;
            self.placeholder = true;
        }
    }

    pub(crate) fn consume_placeholder(&mut self) -> bool {
        if !self.building() || !self.placeholder {
            return false;
        }
        self.placeholder = false;
        true
    }

    pub(crate) fn default_retry(&mut self) -> bool {
        if !self.building()
            || self.environment != Some(EnvironmentChoice::Prebuilt)
            || self.default_retry
        {
            return false;
        }
        self.default_retry = true;
        self.placeholder = false;
        true
    }

    pub(crate) fn created(&mut self) -> bool {
        if !self.building() {
            return false;
        }
        self.phase = Phase::Ready;
        self.placeholder = false;
        true
    }

    pub(crate) fn cancel(&mut self) {
        self.phase = Phase::Cancelled;
        self.placeholder = false;
    }
}

pub(crate) fn decode_locale_name(buffer: &[u16], written: i32) -> Option<String> {
    if written <= 1 {
        return None;
    }
    let slice = &buffer[..(written as usize).min(buffer.len())];
    let len = slice.iter().position(|&unit| unit == 0).unwrap_or(slice.len());
    if len == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&slice[..len]))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ClampedStartupWindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub min_width: Option<u32>,
    pub min_height: Option<u32>,
}

/// Clamp a Windows startup window's outer physical size, minimum size, and centered
/// position strictly inside `work_area` so frameless caption controls never clip
/// off-screen on small or high-DPI displays.
pub(crate) fn clamp_startup_window_to_work_area(
    desired_logical_width: f64,
    desired_logical_height: f64,
    min_logical_width: Option<f64>,
    min_logical_height: Option<f64>,
    scale_factor: f64,
    work_area: PhysicalWorkArea,
) -> Option<ClampedStartupWindowGeometry> {
    if work_area.width == 0
        || work_area.height == 0
        || !scale_factor.is_finite()
        || scale_factor <= 0.0
        || !desired_logical_width.is_finite()
        || !desired_logical_height.is_finite()
        || desired_logical_width <= 0.0
        || desired_logical_height <= 0.0
    {
        return None;
    }

    let to_physical = |logical: f64| -> u32 {
        let scaled = (logical * scale_factor).round();
        if !scaled.is_finite() || scaled < 1.0 {
            1
        } else if scaled >= u32::MAX as f64 {
            u32::MAX
        } else {
            scaled as u32
        }
    };

    let desired_w = to_physical(desired_logical_width);
    let desired_h = to_physical(desired_logical_height);

    let min_width = min_logical_width
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| to_physical(value).min(work_area.width));
    let min_height = min_logical_height
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| to_physical(value).min(work_area.height));

    let width = desired_w.min(work_area.width).max(min_width.unwrap_or(1));
    let height = desired_h.min(work_area.height).max(min_height.unwrap_or(1));

    let slack_x = work_area.width.saturating_sub(width) / 2;
    let slack_y = work_area.height.saturating_sub(height) / 2;
    let x = work_area
        .x
        .saturating_add(i32::try_from(slack_x).unwrap_or(i32::MAX));
    let y = work_area
        .y
        .saturating_add(i32::try_from(slack_y).unwrap_or(i32::MAX));

    Some(ClampedStartupWindowGeometry {
        x,
        y,
        width,
        height,
        min_width,
        min_height,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn environment_completion_waits_for_independent_setup() {
        let mut gate = CreationGate::new(true);
        assert_eq!(gate.environment_ready(EnvironmentChoice::Prebuilt), None);
        assert!(!gate.building());
        assert_eq!(gate.setup_ready(), Some(EnvironmentChoice::Prebuilt));
        assert_eq!(gate.setup_ready(), None);
        assert!(gate.created());
        assert!(!gate.created());
    }

    #[test]
    fn setup_waits_for_the_same_environment_completion() {
        let mut gate = CreationGate::new(true);
        assert_eq!(gate.setup_ready(), None);
        assert_eq!(
            gate.environment_ready(EnvironmentChoice::Prebuilt),
            Some(EnvironmentChoice::Prebuilt)
        );
        assert_eq!(gate.environment_ready(EnvironmentChoice::Default), None);
    }

    #[test]
    fn synchronous_failure_cannot_be_replaced_by_a_late_success() {
        let mut gate = CreationGate::new(true);
        assert_eq!(gate.environment_ready(EnvironmentChoice::Default), None);
        assert!(!gate.accepts_environment());
        assert_eq!(gate.environment_ready(EnvironmentChoice::Prebuilt), None);
        assert_eq!(gate.setup_ready(), Some(EnvironmentChoice::Default));
        assert!(!gate.default_retry());
    }

    #[test]
    fn a_failed_prebuilt_creation_has_only_one_default_retry() {
        let mut gate = CreationGate::new(true);
        gate.setup_ready();
        gate.environment_ready(EnvironmentChoice::Prebuilt);
        assert!(gate.default_retry());
        assert!(!gate.default_retry());
    }

    #[test]
    fn cancellation_retires_pending_and_already_scheduled_creations() {
        for setup_first in [false, true] {
            let mut gate = CreationGate::new(true);
            if setup_first {
                gate.setup_ready();
                gate.environment_ready(EnvironmentChoice::Prebuilt);
                gate.permit_placeholder();
            }
            gate.cancel();
            assert!(!gate.accepts_environment());
            assert_eq!(gate.environment_ready(EnvironmentChoice::Prebuilt), None);
            assert_eq!(gate.setup_ready(), None);
            assert!(!gate.created());
            assert!(!gate.consume_placeholder());
            assert!(!gate.default_retry());
        }
    }

    #[test]
    fn placeholder_is_single_use_and_expires_when_main_is_created() {
        let mut gate = CreationGate::new(true);
        assert!(!gate.consume_placeholder());
        gate.setup_ready();
        gate.environment_ready(EnvironmentChoice::Prebuilt);
        gate.permit_placeholder();
        assert!(gate.consume_placeholder());
        assert!(!gate.consume_placeholder());
        gate.permit_placeholder();
        assert!(!gate.consume_placeholder());
        assert!(gate.created());
        assert!(!gate.consume_placeholder());
    }

    #[test]
    fn an_explicit_nonautomatic_window_is_not_created_by_the_factory() {
        let mut gate = CreationGate::new(false);
        assert_eq!(gate.setup_ready(), None);
        assert_eq!(gate.environment_ready(EnvironmentChoice::Prebuilt), None);
        assert!(!gate.building());
    }

    #[test]
    fn locale_name_decoding_slices_to_returned_length_without_nul_padding() {
        let mut buffer = [0u16; 85];
        for (index, unit) in "en-US".encode_utf16().enumerate() {
            buffer[index] = unit;
        }
        buffer[5] = 0;
        buffer[6] = 'X' as u16;
        assert_eq!(decode_locale_name(&buffer, 6).as_deref(), Some("en-US"));
        assert_eq!(decode_locale_name(&buffer, 0), None);
        assert_eq!(decode_locale_name(&buffer, -1), None);
        assert_eq!(decode_locale_name(&[0u16; 8], 1), None);
    }

    #[test]
    fn clamp_startup_window_fits_inside_small_high_dpi_and_offset_work_areas() {
        // 1024x768 @ 100% with 40px bottom taskbar -> work_area 1024x728.
        let small = clamp_startup_window_to_work_area(
            1200.0,
            800.0,
            Some(800.0),
            Some(600.0),
            1.0,
            PhysicalWorkArea {
                x: 0,
                y: 0,
                width: 1024,
                height: 728,
            },
        )
        .expect("1024x768 clamp");
        assert_eq!(
            small,
            ClampedStartupWindowGeometry {
                x: 0,
                y: 0,
                width: 1024,
                height: 728,
                min_width: Some(800),
                min_height: Some(600),
            }
        );

        // 1280x720 @ 100% with 40px bottom taskbar -> work_area 1280x680.
        let hd = clamp_startup_window_to_work_area(
            1200.0,
            800.0,
            Some(800.0),
            Some(600.0),
            1.0,
            PhysicalWorkArea {
                x: 0,
                y: 0,
                width: 1280,
                height: 680,
            },
        )
        .expect("1280x720 clamp");
        assert_eq!(
            hd,
            ClampedStartupWindowGeometry {
                x: 40,
                y: 0,
                width: 1200,
                height: 680,
                min_width: Some(800),
                min_height: Some(600),
            }
        );

        // 1920x1080 @ 100% with 48px bottom taskbar -> work_area 1920x1032 (unchanged 1200x800).
        let fhd = clamp_startup_window_to_work_area(
            1200.0,
            800.0,
            Some(800.0),
            Some(600.0),
            1.0,
            PhysicalWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1032,
            },
        )
        .expect("1920x1080 clamp");
        assert_eq!(
            fhd,
            ClampedStartupWindowGeometry {
                x: 360,
                y: 116,
                width: 1200,
                height: 800,
                min_width: Some(800),
                min_height: Some(600),
            }
        );

        // 1920x1080 @ 150% DPI with 72px physical taskbar -> work_area 1920x1008 (logical 1280x672).
        let dpi_150 = clamp_startup_window_to_work_area(
            1200.0,
            800.0,
            Some(800.0),
            Some(600.0),
            1.5,
            PhysicalWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1008,
            },
        )
        .expect("1920x1080@150% clamp");
        assert_eq!(
            dpi_150,
            ClampedStartupWindowGeometry {
                x: 60,
                y: 0,
                width: 1800,
                height: 1008,
                min_width: Some(1200),
                min_height: Some(900),
            }
        );

        // 1920x1080 @ 175% DPI with 84px physical taskbar -> work_area 1920x996 (min_height 1050 capped to 996).
        let dpi_175 = clamp_startup_window_to_work_area(
            1200.0,
            800.0,
            Some(800.0),
            Some(600.0),
            1.75,
            PhysicalWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 996,
            },
        )
        .expect("1920x1080@175% clamp");
        assert_eq!(
            dpi_175,
            ClampedStartupWindowGeometry {
                x: 0,
                y: 0,
                width: 1920,
                height: 996,
                min_width: Some(1400),
                min_height: Some(996),
            }
        );

        // Non-zero work_area origin (top & left docked taskbars or secondary monitor offset).
        let offset = clamp_startup_window_to_work_area(
            1200.0,
            800.0,
            Some(800.0),
            Some(600.0),
            1.0,
            PhysicalWorkArea {
                x: 64,
                y: 40,
                width: 1216,
                height: 680,
            },
        )
        .expect("offset work_area clamp");
        assert_eq!(
            offset,
            ClampedStartupWindowGeometry {
                x: 72,
                y: 40,
                width: 1200,
                height: 680,
                min_width: Some(800),
                min_height: Some(600),
            }
        );

        // Zero or non-finite inputs return None.
        assert_eq!(
            clamp_startup_window_to_work_area(
                1200.0,
                800.0,
                Some(800.0),
                Some(600.0),
                1.0,
                PhysicalWorkArea {
                    x: 0,
                    y: 0,
                    width: 0,
                    height: 768,
                },
            ),
            None
        );
        assert_eq!(
            clamp_startup_window_to_work_area(
                1200.0,
                800.0,
                None,
                None,
                0.0,
                PhysicalWorkArea {
                    x: 0,
                    y: 0,
                    width: 1920,
                    height: 1080,
                },
            ),
            None
        );
    }
}
