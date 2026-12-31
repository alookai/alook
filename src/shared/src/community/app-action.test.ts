import { describe, expect, it } from "vitest"
import {
  APP_ACTION_DIALOG_IDS,
  APP_ACTION_INTERNAL_PATHS,
  APP_ACTION_PANEL_BASE_PATH,
  APP_ACTION_PANEL_IDS,
  APP_ACTION_SERVER_SETTINGS_TABS,
  APP_ACTION_USER_SETTINGS_TABS,
  appActionToDeepLink,
  isValidAppActionInternalPath,
  isValidAppActionPanelId,
  openPanelDeepLink,
  parseOpenPanelDeepLink,
  validateAppAction,
} from "./app-action"

describe("unified App Action 0-Zod SSOT", () => {
  it("accepts every closed action primitive including open_panel(tasks)", () => {
    expect(APP_ACTION_PANEL_IDS).toEqual(["tasks"])
    expect(isValidAppActionPanelId("tasks")).toBe(true)
    expect(isValidAppActionPanelId("unknown")).toBe(false)
    expect(isValidAppActionPanelId(123)).toBe(false)

    const appearanceIndex = APP_ACTION_USER_SETTINGS_TABS.indexOf("appearance")
    expect(appearanceIndex).toBeGreaterThanOrEqual(0)
    expect(APP_ACTION_USER_SETTINGS_TABS[appearanceIndex + 1]).toBe("language")

    const validActions = [
      { type: "none" },
      { type: "open_settings", tab: APP_ACTION_USER_SETTINGS_TABS[0] },
      { type: "open_settings", tab: "language" },
      {
        type: "open_server_settings",
        tab: APP_ACTION_SERVER_SETTINGS_TABS[0],
        fallbackTab: "appearance",
      },
      {
        type: "open_server_settings",
        tab: APP_ACTION_SERVER_SETTINGS_TABS[0],
        fallbackTab: "language",
      },
      { type: "open_dialog", dialogId: APP_ACTION_DIALOG_IDS[0] },
      { type: "open_panel", panelId: "tasks" },
      { type: "navigate_internal", path: APP_ACTION_INTERNAL_PATHS[0] },
    ]
    for (const action of validActions) {
      const result = validateAppAction(action)
      expect(result).toEqual({ success: true, data: action })
    }
  })

  it("rejects unknown panels, unknown fields, forbidden keys, and path bypasses", () => {
    const invalidActions: unknown[] = [
      null,
      [],
      { type: "unknown_action" },
      { type: "toString" },
      { type: "valueOf" },
      { type: "hasOwnProperty" },
      { type: "none", extra: 1 },
      { type: "open_panel", panelId: "settings" },
      { type: "open_panel", panelId: 42 },
      { type: "open_panel", panelId: "tasks", extra: true },
      { type: "open_settings", tab: "bogus" },
      { type: "open_server_settings", tab: "bogus", fallbackTab: "bogus" },
      { type: "open_dialog", dialogId: "bogus" },
      { type: "navigate_internal", path: "//evil.example" },
      { type: "navigate_internal", path: "javascript:alert(1)" },
      JSON.parse('{"type":"open_panel","panelId":"tasks","__proto__":{"polluted":true}}'),
    ]
    for (const action of invalidActions) {
      expect(validateAppAction(action).success).toBe(false)
    }

    expect(isValidAppActionInternalPath("/download")).toBe(true)
    expect(isValidAppActionInternalPath("https://alook.ai/download")).toBe(false)
    expect(isValidAppActionInternalPath("/c/me\n/download")).toBe(false)
  })

  it("serializes and parses open_panel deep-links fail-closed with zero pipe chars", () => {
    expect(APP_ACTION_PANEL_BASE_PATH).toBe("/c/me")
    expect(openPanelDeepLink("tasks")).toBe("/c/me?panel=tasks")
    expect(openPanelDeepLink("tasks").includes("|")).toBe(false)
    expect(appActionToDeepLink({ type: "open_panel", panelId: "tasks" })).toBe("/c/me?panel=tasks")
    expect(appActionToDeepLink({ type: "navigate_internal", path: "/c/me/bots" })).toBe("/c/me/bots")
    expect(appActionToDeepLink({ type: "none" })).toBeNull()
    expect(appActionToDeepLink({ type: "open_dialog", dialogId: "quick-switcher" })).toBeNull()

    expect(parseOpenPanelDeepLink("/c/me?panel=tasks")).toEqual({
      type: "open_panel",
      panelId: "tasks",
    })

    for (const bad of [
      null,
      123,
      "",
      "/c/me",
      "/c/me/bots",
      "/c?panel=tasks",
      "/c/me?panel=unknown",
      "/c/me?panel=tasks&extra=1",
      "/c/me?panel=tasks#frag",
      "/c/me?panel=tasks|pipe",
      "/c/me?seq=1",
      "/c/me?panel=tasks?dup=1",
      "//evil.example/c/me?panel=tasks",
      "/c/me/../me?panel=tasks",
      "/c/me\\?panel=tasks",
      "/c/me?panel=tasks\n",
      "/c/me?panel=tasks ",
      `/c/me?panel=${"a".repeat(300)}`,
    ]) {
      expect(parseOpenPanelDeepLink(bad)).toBeNull()
    }
  })
})
