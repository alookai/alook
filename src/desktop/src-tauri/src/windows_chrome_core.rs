use crate::desktop_chrome::{ClientRect, DesktopMaximizeButtonState};

pub const WINDOWS_CAPTION_HEIGHT_LOGICAL_PX: f64 = 38.0;
pub const WINDOWS_CONTROLS_RIGHT_INSET_LOGICAL_PX: f64 = 138.0;
pub const WINDOWS_TOP_RESIZE_BORDER_LOGICAL_PX: f64 = 5.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhysicalRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl PhysicalRect {
    pub fn contains(self, x: i32, y: i32) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowsChromeGeometry {
    pub top: f64,
    pub caption: bool,
    pub right_inset: f64,
    pub supports_snap_hover: bool,
    pub maximize_button_state: DesktopMaximizeButtonState,
}

pub fn windows_chrome_geometry(
    is_fullscreen: bool,
    snap_hover: bool,
    button_state: DesktopMaximizeButtonState,
) -> WindowsChromeGeometry {
    if is_fullscreen {
        WindowsChromeGeometry {
            top: 0.0,
            caption: false,
            right_inset: 0.0,
            supports_snap_hover: false,
            maximize_button_state: DesktopMaximizeButtonState::Idle,
        }
    } else {
        WindowsChromeGeometry {
            top: WINDOWS_CAPTION_HEIGHT_LOGICAL_PX,
            caption: true,
            right_inset: WINDOWS_CONTROLS_RIGHT_INSET_LOGICAL_PX,
            supports_snap_hover: snap_hover,
            maximize_button_state: button_state,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HitTestZone {
    Client,
    TopResize,
    TopLeftResize,
    TopRightResize,
    MaximizeButton,
}

pub fn css_rect_to_physical(rect: ClientRect, zoom: f64, scale_factor: f64) -> Option<PhysicalRect> {
    let rect = rect.validated()?;
    if !zoom.is_finite() || zoom <= 0.0 || !scale_factor.is_finite() || scale_factor <= 0.0 {
        return None;
    }
    let factor = zoom * scale_factor;
    if !factor.is_finite() || factor <= 0.0 {
        return None;
    }
    let left = (rect.x * factor).floor();
    let top = (rect.y * factor).floor();
    let right = ((rect.x + rect.width) * factor).ceil();
    let bottom = ((rect.y + rect.height) * factor).ceil();
    if ![left, top, right, bottom].iter().all(|v| v.is_finite()) {
        return None;
    }
    if left < i32::MIN as f64
        || top < i32::MIN as f64
        || right > i32::MAX as f64
        || bottom > i32::MAX as f64
    {
        return None;
    }
    let physical = PhysicalRect {
        left: left as i32,
        top: top as i32,
        right: right as i32,
        bottom: bottom as i32,
    };
    (physical.right > physical.left && physical.bottom > physical.top).then_some(physical)
}

pub fn top_resize_border_physical(scale_factor: f64) -> i32 {
    if !scale_factor.is_finite() || scale_factor <= 0.0 {
        return WINDOWS_TOP_RESIZE_BORDER_LOGICAL_PX as i32;
    }
    (WINDOWS_TOP_RESIZE_BORDER_LOGICAL_PX * scale_factor)
        .round()
        .clamp(1.0, 32.0) as i32
}

#[allow(clippy::too_many_arguments)]
pub fn classify_client_point(
    x: i32,
    y: i32,
    client_width: i32,
    top_resize_px: i32,
    maximize_rect: Option<PhysicalRect>,
    is_maximized: bool,
    is_fullscreen: bool,
    snap_hover_enabled: bool,
) -> HitTestZone {
    if !is_maximized
        && !is_fullscreen
        && client_width > 0
        && top_resize_px > 0
        && x >= 0
        && x < client_width
        && y >= 0
        && y < top_resize_px
    {
        let corner_px = top_resize_px.min(client_width / 2);
        if corner_px > 0 && x < corner_px {
            return HitTestZone::TopLeftResize;
        }
        if corner_px > 0 && x >= client_width - corner_px {
            return HitTestZone::TopRightResize;
        }
        return HitTestZone::TopResize;
    }
    if !is_fullscreen && snap_hover_enabled && maximize_rect.is_some_and(|rect| rect.contains(x, y))
    {
        return HitTestZone::MaximizeButton;
    }
    HitTestZone::Client
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct MaximizeButtonInteraction {
    state: DesktopMaximizeButtonState,
    pressed_inside: bool,
}

impl MaximizeButtonInteraction {
    pub fn state(&self) -> DesktopMaximizeButtonState {
        self.state
    }

    fn transition(&mut self, next: DesktopMaximizeButtonState) -> Option<DesktopMaximizeButtonState> {
        if self.state == next {
            None
        } else {
            self.state = next;
            Some(next)
        }
    }

    pub fn on_nc_hover(&mut self, in_button: bool) -> Option<DesktopMaximizeButtonState> {
        let next = if !in_button {
            self.pressed_inside = false;
            DesktopMaximizeButtonState::Idle
        } else if self.pressed_inside {
            DesktopMaximizeButtonState::Pressed
        } else {
            DesktopMaximizeButtonState::Hover
        };
        self.transition(next)
    }

    pub fn on_nc_mouse_leave(&mut self) -> Option<DesktopMaximizeButtonState> {
        self.pressed_inside = false;
        self.transition(DesktopMaximizeButtonState::Idle)
    }

    pub fn on_nc_lbutton_down(&mut self, in_button: bool) -> Option<DesktopMaximizeButtonState> {
        if in_button {
            self.pressed_inside = true;
            self.transition(DesktopMaximizeButtonState::Pressed)
        } else {
            self.pressed_inside = false;
            self.transition(DesktopMaximizeButtonState::Idle)
        }
    }

    pub fn on_nc_lbutton_up(
        &mut self,
        in_button: bool,
    ) -> (bool, Option<DesktopMaximizeButtonState>) {
        let should_toggle = self.pressed_inside && in_button;
        self.pressed_inside = false;
        let next = if in_button {
            DesktopMaximizeButtonState::Hover
        } else {
            DesktopMaximizeButtonState::Idle
        };
        (should_toggle, self.transition(next))
    }

    pub fn reset(&mut self) -> Option<DesktopMaximizeButtonState> {
        self.pressed_inside = false;
        self.transition(DesktopMaximizeButtonState::Idle)
    }
}

pub fn dwm_border_colorref(dark: bool) -> u32 {
    if dark {
        0x0026_2626
    } else {
        0x00D3_DBDF
    }
}

pub fn supports_win11_snap_layouts(dwm_rounded_ok: bool, child_subclass_installed: bool) -> bool {
    dwm_rounded_ok && child_subclass_installed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_rect_to_physical_scales_by_zoom_and_dpi_and_rejects_invalid_inputs() {
        let rect = ClientRect {
            x: 1108.0,
            y: 0.0,
            width: 46.0,
            height: 38.0,
        };
        assert_eq!(
            css_rect_to_physical(rect, 1.0, 1.0),
            Some(PhysicalRect {
                left: 1108,
                top: 0,
                right: 1154,
                bottom: 38,
            })
        );
        assert_eq!(
            css_rect_to_physical(rect, 1.25, 1.5),
            Some(PhysicalRect {
                left: 2077,
                top: 0,
                right: 2164,
                bottom: 72,
            })
        );
        assert_eq!(css_rect_to_physical(rect, 0.0, 1.0), None);
        assert_eq!(css_rect_to_physical(rect, 1.0, f64::NAN), None);
        assert_eq!(
            css_rect_to_physical(
                ClientRect {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 38.0
                },
                1.0,
                1.0
            ),
            None
        );
    }

    #[test]
    fn classify_client_point_prioritizes_top_resize_when_unmaximized_and_matches_maximize_rect() {
        let max_rect = Some(PhysicalRect {
            left: 1108,
            top: 0,
            right: 1154,
            bottom: 38,
        });
        assert_eq!(
            top_resize_border_physical(1.0),
            WINDOWS_TOP_RESIZE_BORDER_LOGICAL_PX as i32
        );
        assert_eq!(top_resize_border_physical(1.5), 8);
        assert_eq!(top_resize_border_physical(0.0), 5);
        assert_eq!(WINDOWS_CAPTION_HEIGHT_LOGICAL_PX, 38.0);
        assert_eq!(WINDOWS_CONTROLS_RIGHT_INSET_LOGICAL_PX, 138.0);

        assert_eq!(
            classify_client_point(1120, 2, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopResize
        );
        assert_eq!(
            classify_client_point(1120, 20, 1200, 5, max_rect, false, false, true),
            HitTestZone::MaximizeButton
        );
        assert_eq!(
            classify_client_point(1120, 2, 1200, 5, max_rect, true, false, true),
            HitTestZone::MaximizeButton
        );
        assert_eq!(
            classify_client_point(1120, 20, 1200, 5, max_rect, false, false, false),
            HitTestZone::Client
        );
        assert_eq!(
            classify_client_point(1120, 20, 1200, 5, None, false, false, true),
            HitTestZone::Client
        );
        assert_eq!(
            classify_client_point(500, 2, 1200, 5, max_rect, false, true, true),
            HitTestZone::Client
        );
        assert_eq!(
            classify_client_point(1120, 20, 1200, 5, max_rect, false, true, true),
            HitTestZone::Client
        );
        assert_eq!(
            classify_client_point(0, 0, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopLeftResize
        );
        assert_eq!(
            classify_client_point(4, 4, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopLeftResize
        );
        assert_eq!(
            classify_client_point(5, 2, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopResize
        );
        assert_eq!(
            classify_client_point(1195, 2, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopRightResize
        );
        assert_eq!(
            classify_client_point(1199, 4, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopRightResize
        );
        assert_eq!(
            classify_client_point(1194, 2, 1200, 5, max_rect, false, false, true),
            HitTestZone::TopResize
        );
        assert_eq!(
            classify_client_point(0, 0, 1200, 5, max_rect, true, false, true),
            HitTestZone::Client
        );
        assert_eq!(
            classify_client_point(0, 0, 1200, 5, max_rect, false, true, true),
            HitTestZone::Client
        );
    }

    #[test]
    fn windows_chrome_geometry_zeroes_fullscreen_insets_and_disables_snap_hover() {
        let windowed = windows_chrome_geometry(false, true, DesktopMaximizeButtonState::Hover);
        assert_eq!(windowed.top, WINDOWS_CAPTION_HEIGHT_LOGICAL_PX);
        assert!(windowed.caption);
        assert_eq!(windowed.right_inset, WINDOWS_CONTROLS_RIGHT_INSET_LOGICAL_PX);
        assert!(windowed.supports_snap_hover);
        assert_eq!(
            windowed.maximize_button_state,
            DesktopMaximizeButtonState::Hover
        );

        let fullscreen = windows_chrome_geometry(true, true, DesktopMaximizeButtonState::Pressed);
        assert_eq!(fullscreen.top, 0.0);
        assert!(!fullscreen.caption);
        assert_eq!(fullscreen.right_inset, 0.0);
        assert!(!fullscreen.supports_snap_hover);
        assert_eq!(
            fullscreen.maximize_button_state,
            DesktopMaximizeButtonState::Idle
        );
    }

    #[test]
    fn maximize_button_interaction_transitions_hover_press_release_and_reset_cleanly() {
        let mut interaction = MaximizeButtonInteraction::default();
        assert_eq!(interaction.state(), DesktopMaximizeButtonState::Idle);
        assert_eq!(interaction.on_nc_hover(false), None);
        assert_eq!(
            interaction.on_nc_hover(true),
            Some(DesktopMaximizeButtonState::Hover)
        );
        assert_eq!(interaction.on_nc_hover(true), None);
        assert_eq!(
            interaction.on_nc_lbutton_down(true),
            Some(DesktopMaximizeButtonState::Pressed)
        );
        assert_eq!(
            interaction.on_nc_lbutton_up(true),
            (true, Some(DesktopMaximizeButtonState::Hover))
        );
        assert_eq!(
            interaction.on_nc_lbutton_up(true),
            (false, None)
        );
        assert_eq!(
            interaction.on_nc_lbutton_down(true),
            Some(DesktopMaximizeButtonState::Pressed)
        );
        assert_eq!(
            interaction.on_nc_lbutton_up(false),
            (false, Some(DesktopMaximizeButtonState::Idle))
        );
        assert_eq!(
            interaction.on_nc_hover(true),
            Some(DesktopMaximizeButtonState::Hover)
        );
        assert_eq!(
            interaction.on_nc_mouse_leave(),
            Some(DesktopMaximizeButtonState::Idle)
        );
        assert_eq!(
            interaction.on_nc_lbutton_down(true),
            Some(DesktopMaximizeButtonState::Pressed)
        );
        assert_eq!(
            interaction.reset(),
            Some(DesktopMaximizeButtonState::Idle)
        );
        assert_eq!(interaction.on_nc_lbutton_down(false), None);
    }

    #[test]
    fn dwm_border_and_snap_capability_helpers_are_deterministic() {
        assert_ne!(dwm_border_colorref(true), dwm_border_colorref(false));
        assert!(supports_win11_snap_layouts(true, true));
        assert!(!supports_win11_snap_layouts(false, true));
        assert!(!supports_win11_snap_layouts(true, false));
    }
}
