import { afterEach, describe, expect, it, vi } from "vitest"
import {
  defaultDesktopAutostartController,
  isDesktopAutostartRuntime,
  isUnsupportedAutostartCommandError,
  parseDesktopAutostartStatus,
} from "./desktop-autostart"

function setDesktopGlobals(options: {
  tauri?: boolean
  formFactor?: "desktop" | "mobile"
  invoke?: (cmd: string, args?: unknown) => Promise<unknown>
}) {
  const g = globalThis as Record<string, unknown>
  if (!options.tauri) {
    Reflect.deleteProperty(g, "window")
    return
  }
  const win: Record<string, unknown> = {
    __TAURI__: {
      core: {
        invoke: options.invoke ?? vi.fn(async () => ({})),
      },
    },
  }
  if (options.formFactor) {
    win.__ALOOK_NATIVE_RUNTIME__ = { formFactor: options.formFactor }
  }
  g.window = win
}

afterEach(() => {
  Reflect.deleteProperty(globalThis as Record<string, unknown>, "window")
})

describe("parseDesktopAutostartStatus", () => {
  it("normalizes a valid supported payload with exact booleans", () => {
    expect(
      parseDesktopAutostartStatus({
        supported: true,
        enabled: true,
        requiresApproval: false,
        disabledBySystem: false,
        canOpenOsSettings: true,
      }),
    ).toEqual({
      supported: true,
      enabled: true,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: true,
    })
  })

  it("coerces malformed or unsupported payloads fail-closed and trims unsupportedReason", () => {
    expect(parseDesktopAutostartStatus(null)).toEqual({
      supported: false,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: false,
      unsupportedReason: "unavailable",
    })
    expect(
      parseDesktopAutostartStatus({
        supported: false,
        enabled: true,
        requiresApproval: true,
        disabledBySystem: true,
        canOpenOsSettings: true,
        unsupportedReason: "  uninstalled_location  ",
      }),
    ).toEqual({
      supported: false,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: false,
      unsupportedReason: "uninstalled_location",
    })
    expect(
      parseDesktopAutostartStatus({
        supported: true,
        enabled: "true",
        requiresApproval: 1,
        disabledBySystem: null,
        canOpenOsSettings: "yes",
      }),
    ).toEqual({
      supported: true,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: false,
    })
  })
})

describe("isUnsupportedAutostartCommandError", () => {
  it("matches older shell ACL and unknown command rejections", () => {
    expect(isUnsupportedAutostartCommandError("Command desktop_autostart_status not found")).toBe(true)
    expect(isUnsupportedAutostartCommandError(new Error("Command desktop_autostart_status not allowed"))).toBe(true)
    expect(isUnsupportedAutostartCommandError("unknown command")).toBe(true)
    expect(isUnsupportedAutostartCommandError("autostart_dev_build")).toBe(true)
    expect(
      isUnsupportedAutostartCommandError({
        code: "autostart_dev_build",
        message: "Launch at login is unavailable in development builds.",
      }),
    ).toBe(true)
    expect(
      isUnsupportedAutostartCommandError({
        code: "autostart_unsupported",
        message: "Launch at login is not supported on this platform.",
      }),
    ).toBe(true)
    expect(isUnsupportedAutostartCommandError("autostart_write_failed")).toBe(false)
  })
})

describe("defaultDesktopAutostartController", () => {
  it("fails closed on Web and Mobile runtimes without invoking Tauri", async () => {
    setDesktopGlobals({ tauri: false })
    expect(isDesktopAutostartRuntime()).toBe(false)
    await expect(defaultDesktopAutostartController.getStatus()).resolves.toEqual({
      supported: false,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: false,
      unsupportedReason: "unsupported_platform",
    })
    await expect(defaultDesktopAutostartController.setEnabled(true)).rejects.toThrow("autostart_unsupported")
    await expect(defaultDesktopAutostartController.openSystemSettings()).rejects.toThrow(
      "autostart_settings_unavailable",
    )

    const mobileInvoke = vi.fn(async () => ({ supported: true, enabled: true }))
    setDesktopGlobals({ tauri: true, formFactor: "mobile", invoke: mobileInvoke })
    expect(isDesktopAutostartRuntime()).toBe(false)
    await expect(defaultDesktopAutostartController.getStatus()).resolves.toMatchObject({
      supported: false,
      unsupportedReason: "unsupported_platform",
    })
    expect(mobileInvoke).not.toHaveBeenCalled()
  })

  it("falls back cleanly to shell_outdated on N-1 older Desktop shells", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("desktop_autostart_status. Command desktop_autostart_status not allowed by ACL")
    })
    setDesktopGlobals({ tauri: true, formFactor: "desktop", invoke })
    expect(isDesktopAutostartRuntime()).toBe(true)

    await expect(defaultDesktopAutostartController.getStatus()).resolves.toEqual({
      supported: false,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: false,
      unsupportedReason: "shell_outdated",
    })
    expect(invoke).toHaveBeenCalledWith("desktop_autostart_status", undefined)
  })

  it("rethrows unexpected native errors from getStatus and invokes setEnabled/openSystemSettings", async () => {
    const invoke = vi.fn(async (cmd: string, args?: unknown) => {
      if (cmd === "desktop_autostart_status") {
        throw new Error("autostart_io_error")
      }
      if (cmd === "desktop_autostart_set_enabled") {
        const enabled = (args as { enabled?: boolean })?.enabled === true
        return {
          supported: true,
          enabled,
          requiresApproval: false,
          disabledBySystem: false,
          canOpenOsSettings: false,
        }
      }
      return undefined
    })
    setDesktopGlobals({ tauri: true, formFactor: "desktop", invoke })

    await expect(defaultDesktopAutostartController.getStatus()).rejects.toThrow("autostart_io_error")
    await expect(defaultDesktopAutostartController.setEnabled(true)).resolves.toEqual({
      supported: true,
      enabled: true,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: false,
    })
    expect(invoke).toHaveBeenCalledWith("desktop_autostart_set_enabled", { enabled: true })

    await expect(defaultDesktopAutostartController.openSystemSettings()).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith("desktop_autostart_open_settings", undefined)
  })
})
