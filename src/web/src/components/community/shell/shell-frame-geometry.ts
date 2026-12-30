export const COMMUNITY_RAIL_WIDTH = 56
export const COMMUNITY_SURFACE_BORDER_WIDTH = 1
export const COMMUNITY_SEPARATOR_WIDTH = 1
export const COMMUNITY_USER_BAR_DESKTOP_INSET = 8
export const COMMUNITY_COMPOSER_DESKTOP_INSET = 12
export const COMMUNITY_SIDEBAR_DEFAULT_WIDTH = 317
export const COMMUNITY_SIDEBAR_MIN_WIDTH = 152
export const COMMUNITY_SIDEBAR_MAX_WIDTH = 360
export const COMMUNITY_USER_BAR_DESKTOP_HEIGHT = 60
export const COMMUNITY_USER_BAR_DESKTOP_HEIGHT_CSS =
  `${COMMUNITY_USER_BAR_DESKTOP_HEIGHT}px`
export const COMMUNITY_USER_BAR_BASE_HEIGHT = 68
export const COMMUNITY_USER_BAR_HEIGHT_CSS =
  `${COMMUNITY_USER_BAR_BASE_HEIGHT}px`
export const COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS = "60px"

export function resolveCommunityUserBarClearancePx(
  breakpoint: "mobile" | "desktop" | "unknown",
) {
  return breakpoint === "desktop"
    ? COMMUNITY_USER_BAR_DESKTOP_HEIGHT
    : COMMUNITY_USER_BAR_BASE_HEIGHT
}
const COMMUNITY_LAYOUT_STORAGE_KEY = "react-resizable-panels:community-shell"
export const COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE = "data-community-shell-layout"
export const COMMUNITY_LAYOUT_PREPAINT_SIDEBAR_WIDTH = "--community-shell-prepaint-sidebar-width"
export const COMMUNITY_LAYOUT_PREPAINT_USER_BAR_WIDTH = "--community-shell-prepaint-user-bar-width"

const COMMUNITY_VIEWPORT_TRACK_CORRECTION_PX =
  COMMUNITY_RAIL_WIDTH + (COMMUNITY_SURFACE_BORDER_WIDTH * 2) + COMMUNITY_SEPARATOR_WIDTH
const COMMUNITY_USER_BAR_FIXED_WIDTH_PX =
  COMMUNITY_RAIL_WIDTH + COMMUNITY_SURFACE_BORDER_WIDTH + COMMUNITY_SEPARATOR_WIDTH

export const communityShellLayoutBootstrapScript =
  `try{var r=localStorage.getItem(${JSON.stringify(COMMUNITY_LAYOUT_STORAGE_KEY)});`
  + `if(r){var p=JSON.parse(r),s=p&&p.sidebar,m=p&&p.main;`
  + `if(!Number.isFinite(s)||!Number.isFinite(m)){`
  + `var e=p&&typeof p==="object"?Object.entries(p):[];`
  + `if(e.length===1){var k=e[0][0].split(","),l=e[0][1]&&e[0][1].layout;`
  + `if(Array.isArray(l)&&l.length===k.length){s=l[k.indexOf("sidebar")];m=l[k.indexOf("main")]}}}`
  + `if(Number.isFinite(s)&&Number.isFinite(m)&&s>=0&&s<=100&&m>=0&&m<=100){`
  + `var c=Number((s*${COMMUNITY_VIEWPORT_TRACK_CORRECTION_PX}/100).toFixed(6)),`
  + `d=document.documentElement;`
  + `d.style.setProperty(${JSON.stringify(COMMUNITY_LAYOUT_PREPAINT_SIDEBAR_WIDTH)},`
  + `"clamp(${COMMUNITY_SIDEBAR_MIN_WIDTH}px, calc((100vw - var(--app-safe-area-left)`
  + ` - var(--app-safe-area-right)) * "+s/100+" - "+c+"px), ${COMMUNITY_SIDEBAR_MAX_WIDTH}px)");`
  + `d.style.setProperty(${JSON.stringify(COMMUNITY_LAYOUT_PREPAINT_USER_BAR_WIDTH)},`
  + `"calc(var(${COMMUNITY_LAYOUT_PREPAINT_SIDEBAR_WIDTH}) + ${COMMUNITY_USER_BAR_FIXED_WIDTH_PX}px)");`
  + `d.setAttribute(${JSON.stringify(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)},"")}}}catch{}`

export function mobileInboxAvailableHeight(
  viewportHeight: number,
  safeAreaTop = 0,
  safeAreaBottom = 0,
) {
  return Math.max(
    0,
    viewportHeight
      - COMMUNITY_USER_BAR_BASE_HEIGHT
      - safeAreaTop
      - safeAreaBottom,
  )
}

export function desktopUserBarOverlayWidth(sidebarWidth: number) {
  return sidebarWidth
    + COMMUNITY_RAIL_WIDTH
    + COMMUNITY_SURFACE_BORDER_WIDTH
    + COMMUNITY_SEPARATOR_WIDTH
}

export function desktopUserBarOverlayCssWidth(
  sidebarPercentage: number,
  constrainToPanelBounds: boolean,
) {
  const percentage = Math.min(100, Math.max(0, sidebarPercentage))
  const panelTrackInset = constrainToPanelBounds
    ? (COMMUNITY_SURFACE_BORDER_WIDTH * 2) + COMMUNITY_SEPARATOR_WIDTH
    : COMMUNITY_SURFACE_BORDER_WIDTH
  const percentageTrackCorrection = Number(
    (percentage * panelTrackInset / 100).toFixed(6),
  )
  const percentageWidth = `calc(${percentage}% - ${percentageTrackCorrection}px)`
  const sidebarWidth = constrainToPanelBounds
    ? `clamp(${COMMUNITY_SIDEBAR_MIN_WIDTH}px, ${percentageWidth}, ${COMMUNITY_SIDEBAR_MAX_WIDTH}px)`
    : percentageWidth
  const fixedWidth = COMMUNITY_RAIL_WIDTH
    + COMMUNITY_SURFACE_BORDER_WIDTH
    + (constrainToPanelBounds ? COMMUNITY_SEPARATOR_WIDTH : 0)
  return `calc(${sidebarWidth} + ${fixedWidth}px)`
}

export function desktopUserBarInitialOverlayCssWidth(
  persistedSidebarPercentage?: number,
) {
  return persistedSidebarPercentage === undefined
    ? `${desktopUserBarOverlayWidth(COMMUNITY_SIDEBAR_DEFAULT_WIDTH)}px`
    : desktopUserBarOverlayCssWidth(persistedSidebarPercentage, true)
}

export function desktopSidebarRestoreTarget(
  cachedSidebarWidth?: number,
  persistedSidebarPercentage?: number,
): number | string {
  if (cachedSidebarWidth !== undefined) return cachedSidebarWidth
  if (persistedSidebarPercentage !== undefined) {
    return `${persistedSidebarPercentage}%`
  }
  return COMMUNITY_SIDEBAR_DEFAULT_WIDTH
}
