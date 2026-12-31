const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const INTERNAL_PATH_RE = /^\/(?!\/)[A-Za-z0-9/_-]{1,127}$/
const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])

export const APP_ACTION_USER_SETTINGS_TABS = [
  "profile", "appearance", "language", "advanced", "privacy", "terms", "billing",
  "storage", "automation", "notifications", "startup", "computer_use",
] as const
export type AppActionUserSettingsTab = (typeof APP_ACTION_USER_SETTINGS_TABS)[number]

export const APP_ACTION_SERVER_SETTINGS_TABS = [
  "overview", "trust", "channels", "members", "invites", "notifications", "bot-privacy", "appearance",
] as const
export type AppActionServerSettingsTab = (typeof APP_ACTION_SERVER_SETTINGS_TABS)[number]

export const APP_ACTION_DIALOG_IDS = [
  "create-server", "quick-switcher", "create-group-dm", "add-friend",
] as const
export type AppActionDialogId = (typeof APP_ACTION_DIALOG_IDS)[number]

export const APP_ACTION_PANEL_IDS = ["tasks"] as const
export type AppActionPanelId = (typeof APP_ACTION_PANEL_IDS)[number]
export const APP_ACTION_PANEL_BASE_PATH = "/c/me" as const
const APP_ACTION_PANEL_QUERY_PARAM = "panel"

export const APP_ACTION_INTERNAL_PATHS = [
  "/c/me", "/c/me/friends", "/c/me/machines", "/c/me/bots",
  "/c/me/schedule", "/c/me/privacy", "/download",
] as const
export type AppActionInternalPath = (typeof APP_ACTION_INTERNAL_PATHS)[number]

export type AppAction =
  | { readonly type: "none" }
  | { readonly type: "open_settings"; readonly tab: AppActionUserSettingsTab }
  | {
      readonly type: "open_server_settings"; readonly tab: AppActionServerSettingsTab
      readonly fallbackTab: AppActionUserSettingsTab
    }
  | { readonly type: "open_dialog"; readonly dialogId: AppActionDialogId }
  | { readonly type: "open_panel"; readonly panelId: AppActionPanelId }
  | { readonly type: "navigate_internal"; readonly path: AppActionInternalPath }

export interface AppActionValidationIssue { readonly path: string; readonly code: string; readonly message: string }

export type AppActionValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: string; readonly issues: readonly AppActionValidationIssue[] }

const USER_TAB_SET: ReadonlySet<string> = new Set(APP_ACTION_USER_SETTINGS_TABS)
const SERVER_TAB_SET: ReadonlySet<string> = new Set(APP_ACTION_SERVER_SETTINGS_TABS)
const DIALOG_ID_SET: ReadonlySet<string> = new Set(APP_ACTION_DIALOG_IDS)
const PANEL_ID_SET: ReadonlySet<string> = new Set(APP_ACTION_PANEL_IDS)
const INTERNAL_PATH_SET: ReadonlySet<string> = new Set(APP_ACTION_INTERNAL_PATHS)

const ACTION_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["none", new Set(["type"])],
  ["open_settings", new Set(["type", "tab"])],
  ["open_server_settings", new Set(["type", "tab", "fallbackTab"])],
  ["open_dialog", new Set(["type", "dialogId"])],
  ["open_panel", new Set(["type", "panelId"])],
  ["navigate_internal", new Set(["type", "path"])],
])

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export function hasForbiddenAppActionKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  if (Array.isArray(value)) return value.some(hasForbiddenAppActionKey)
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key) || hasForbiddenAppActionKey((value as Record<string, unknown>)[key])) {
      return true
    }
  }
  return false
}

export function isValidAppActionInternalPath(value: unknown): value is AppActionInternalPath {
  return typeof value === "string" && !CONTROL_CHAR_RE.test(value)
    && !value.includes("..") && !value.includes("//") && !value.includes("\\")
    && INTERNAL_PATH_RE.test(value) && INTERNAL_PATH_SET.has(value)
}

export const isValidAppActionPanelId = (value: unknown): value is AppActionPanelId =>
  typeof value === "string" && PANEL_ID_SET.has(value)

export function openPanelDeepLink(panelId: AppActionPanelId): string {
  return `${APP_ACTION_PANEL_BASE_PATH}?${APP_ACTION_PANEL_QUERY_PARAM}=${panelId}`
}

export function appActionToDeepLink(action: AppAction): string | null {
  if (action.type === "open_panel" && isValidAppActionPanelId(action.panelId)) {
    return openPanelDeepLink(action.panelId)
  }
  if (action.type === "navigate_internal" && isValidAppActionInternalPath(action.path)) {
    return action.path
  }
  return null
}

export function parseOpenPanelDeepLink(
  raw: unknown,
): Extract<AppAction, { type: "open_panel" }> | null {
  if (
    typeof raw !== "string"
    || raw.length === 0
    || raw.length > 300
    || CONTROL_CHAR_RE.test(raw)
    || /\s/.test(raw)
    || raw.includes("..")
    || raw.includes("//")
    || raw.includes("\\")
    || raw.includes("|")
    || raw.includes("#")
  ) {
    return null
  }
  const qIdx = raw.indexOf("?")
  if (qIdx < 0 || raw.indexOf("?", qIdx + 1) >= 0) return null
  if (raw.slice(0, qIdx) !== APP_ACTION_PANEL_BASE_PATH) return null
  const query = raw.slice(qIdx + 1)
  if (query.includes("&")) return null
  const prefix = `${APP_ACTION_PANEL_QUERY_PARAM}=`
  if (!query.startsWith(prefix)) return null
  const panelId = query.slice(prefix.length)
  if (!isValidAppActionPanelId(panelId)) return null
  return { type: "open_panel", panelId }
}

export function validateAppActionInto(
  raw: unknown,
  path: string,
  issues: AppActionValidationIssue[],
  extraAllowedKeys?: ReadonlySet<string>,
): AppAction | null {
  const p = (field: string) => (path ? `${path}.${field}` : field)
  if (!isPlainObject(raw) || typeof raw.type !== "string") {
    issues.push({ path: path || "action", code: "invalid_type", message: "Action must be an object with type" })
    return null
  }
  const baseKeys = ACTION_KEYS.get(raw.type)
  if (!baseKeys) {
    issues.push({ path: p("type"), code: "invalid_action_type", message: `Unsupported action type "${raw.type}"` })
    return null
  }
  const before = issues.length
  for (const key of Object.keys(raw)) {
    if (!baseKeys.has(key) && !(raw.type !== "none" && extraAllowedKeys?.has(key))) {
      issues.push({ path: p(key), code: "unknown_key", message: `Unexpected key "${key}"` })
    }
  }
  if (raw.type === "none") return issues.length === before ? { type: "none" } : null
  if (raw.type === "open_settings") {
    if (typeof raw.tab !== "string" || !USER_TAB_SET.has(raw.tab)) {
      issues.push({ path: p("tab"), code: "invalid_settings_tab", message: "Unsupported user settings tab" })
    }
    return issues.length === before ? { type: "open_settings", tab: raw.tab as AppActionUserSettingsTab } : null
  }
  if (raw.type === "open_server_settings") {
    if (typeof raw.tab !== "string" || !SERVER_TAB_SET.has(raw.tab)) {
      issues.push({ path: p("tab"), code: "invalid_server_tab", message: "Unsupported server settings tab" })
    }
    if (typeof raw.fallbackTab !== "string" || !USER_TAB_SET.has(raw.fallbackTab)) {
      issues.push({ path: p("fallbackTab"), code: "invalid_fallback_tab", message: "Unsupported fallback tab" })
    }
    return issues.length === before
      ? {
          type: "open_server_settings",
          tab: raw.tab as AppActionServerSettingsTab,
          fallbackTab: raw.fallbackTab as AppActionUserSettingsTab,
        }
      : null
  }
  if (raw.type === "open_dialog") {
    if (typeof raw.dialogId !== "string" || !DIALOG_ID_SET.has(raw.dialogId)) {
      issues.push({ path: p("dialogId"), code: "invalid_dialog_id", message: "Unsupported dialogId" })
    }
    return issues.length === before ? { type: "open_dialog", dialogId: raw.dialogId as AppActionDialogId } : null
  }
  if (raw.type === "open_panel") {
    if (!isValidAppActionPanelId(raw.panelId)) {
      issues.push({ path: p("panelId"), code: "invalid_panel_id", message: "Unsupported panelId" })
    }
    return issues.length === before ? { type: "open_panel", panelId: raw.panelId as AppActionPanelId } : null
  }
  if (!isValidAppActionInternalPath(raw.path)) {
    issues.push({ path: p("path"), code: "invalid_internal_path", message: "Path must be an allowlisted route" })
  }
  return issues.length === before ? { type: "navigate_internal", path: raw.path as AppActionInternalPath } : null
}

export function validateAppAction(raw: unknown): AppActionValidationResult<AppAction> {
  if (hasForbiddenAppActionKey(raw)) {
    const issue: AppActionValidationIssue = {
      path: "action",
      code: "forbidden_key",
      message: "Action contains forbidden object key",
    }
    return { success: false, error: issue.message, issues: [issue] }
  }
  const issues: AppActionValidationIssue[] = []
  const data = validateAppActionInto(raw, "", issues)
  if (issues.length > 0 || !data) {
    return { success: false, error: issues[0]?.message ?? "Invalid app action", issues }
  }
  return { success: true, data }
}
