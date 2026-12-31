import {
  APP_ACTION_PANEL_BASE_PATH,
  isValidAppActionInternalPath,
  isValidAppActionPanelId,
  type AppAction,
  type AppActionDialogId,
  type AppActionServerSettingsTab,
  type AppActionUserSettingsTab,
} from "@alook/shared/app-action"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { openExternalLink } from "@/lib/external-link"

const FALLBACK_DOWNLOAD_URL = "https://alook.ai/download"

export type AppActionDispatchSurface = "live_status" | "home_widget" | "url" | "spotlight"

export type AppActionDispatchDeps = {
  readonly source: AppActionDispatchSurface
  readonly isMobile: boolean
  readonly currentPathname?: string
  readonly openTasksPanel: () => void
  readonly navigate: (path: string) => void
  readonly openSettings?: (tab: AppActionUserSettingsTab) => void
  readonly openServerSettings?: (
    tab: AppActionServerSettingsTab,
    fallbackTab: AppActionUserSettingsTab,
  ) => boolean | void
  readonly openDialog?: (dialogId: AppActionDialogId) => void
  readonly openExternal?: (url: string) => void
  readonly startedAtMs?: number
}

export type AppActionDispatchErrorCode =
  | "invalid_action"
  | "unknown_panel"
  | "unhandled_action"

export type AppActionDispatchResult =
  | { readonly ok: true; readonly handled: boolean }
  | { readonly ok: false; readonly handled: false; readonly errorCode: AppActionDispatchErrorCode }

function computeDurationMs(startedAtMs: number | undefined): number | undefined {
  if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs)) return undefined
  const elapsed = Date.now() - startedAtMs
  return Math.max(0, Math.min(86_400_000, Math.round(elapsed)))
}

function resolveDownloadExternalUrl(): string {
  if (typeof window !== "undefined") {
    const protocol = window.location?.protocol
    if (protocol === "http:" || protocol === "https:") {
      return new URL("/download", window.location.origin).toString()
    }
  }
  return FALLBACK_DOWNLOAD_URL
}

function defaultOpenExternal(): void {
  void openExternalLink(resolveDownloadExternalUrl())
}

function trackDispatch(
  surface: AppActionDispatchSurface,
  target: string,
  outcome: "ok" | "error",
  startedAtMs?: number,
  errorCode?: AppActionDispatchErrorCode,
): void {
  const durationMs = computeDurationMs(startedAtMs)
  trackAnalyticsEvent({
    kind: "operation",
    name: "app_action.dispatch",
    surface,
    target,
    outcome,
    ...(errorCode ? { errorCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
}

export function dispatchAppAction(
  action: AppAction,
  deps: AppActionDispatchDeps,
): AppActionDispatchResult {
  if (action.type === "none") {
    return { ok: true, handled: false }
  }

  if (action.type === "open_panel") {
    if (!isValidAppActionPanelId(action.panelId)) {
      trackDispatch(deps.source, "open_panel", "error", deps.startedAtMs, "unknown_panel")
      return { ok: false, handled: false, errorCode: "unknown_panel" }
    }
    if (deps.isMobile && deps.currentPathname !== APP_ACTION_PANEL_BASE_PATH) {
      deps.navigate(APP_ACTION_PANEL_BASE_PATH)
    }
    deps.openTasksPanel()
    trackDispatch(deps.source, `open_panel.${action.panelId}`, "ok", deps.startedAtMs)
    return { ok: true, handled: true }
  }

  if (action.type === "navigate_internal") {
    if (!isValidAppActionInternalPath(action.path)) {
      trackDispatch(deps.source, "navigate_internal", "error", deps.startedAtMs, "invalid_action")
      return { ok: false, handled: false, errorCode: "invalid_action" }
    }
    const target = action.path === "/download" ? "navigate_download" : "navigate_internal"
    if (action.path === "/download") {
      if (deps.openExternal) deps.openExternal("/download")
      else defaultOpenExternal()
    } else {
      deps.navigate(action.path)
    }
    trackDispatch(deps.source, target, "ok", deps.startedAtMs)
    return { ok: true, handled: true }
  }

  if (action.type === "open_settings") {
    if (!deps.openSettings) {
      trackDispatch(deps.source, "open_settings", "error", deps.startedAtMs, "unhandled_action")
      return { ok: false, handled: false, errorCode: "unhandled_action" }
    }
    deps.openSettings(action.tab)
    trackDispatch(deps.source, "open_settings", "ok", deps.startedAtMs)
    return { ok: true, handled: true }
  }

  if (action.type === "open_server_settings") {
    if (deps.openServerSettings && deps.openServerSettings(action.tab, action.fallbackTab) !== false) {
      trackDispatch(deps.source, "open_server_settings", "ok", deps.startedAtMs)
      return { ok: true, handled: true }
    }
    if (deps.openSettings) {
      deps.openSettings(action.fallbackTab)
      trackDispatch(deps.source, "open_settings", "ok", deps.startedAtMs)
      return { ok: true, handled: true }
    }
    trackDispatch(deps.source, "open_server_settings", "error", deps.startedAtMs, "unhandled_action")
    return { ok: false, handled: false, errorCode: "unhandled_action" }
  }

  if (action.type === "open_dialog") {
    if (!deps.openDialog) {
      trackDispatch(deps.source, "open_dialog", "error", deps.startedAtMs, "unhandled_action")
      return { ok: false, handled: false, errorCode: "unhandled_action" }
    }
    deps.openDialog(action.dialogId)
    trackDispatch(deps.source, "open_dialog", "ok", deps.startedAtMs)
    return { ok: true, handled: true }
  }

  trackDispatch(deps.source, "unknown", "error", deps.startedAtMs, "invalid_action")
  return { ok: false, handled: false, errorCode: "invalid_action" }
}
