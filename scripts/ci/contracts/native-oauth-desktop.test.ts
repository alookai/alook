import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
const root = resolve(import.meta.dirname, "../../../src/desktop/src-tauri")
const read = (file: string) => readFileSync(resolve(root, file), "utf8")
type Capability = { identifier: string; local?: boolean; remote?: { urls: string[] }; windows: string[]; webviews?: string[]; platforms?: string[]; permissions: (string | { identifier: string })[] }
type Config = { app: { security: { capabilities: (string | Capability)[] } }; build: { frontendDist: string }; plugins?: { "deep-link"?: unknown } }
const production: Config = JSON.parse(read("tauri.conf.json"))
const development: Config = JSON.parse(read("tauri.dev.conf.json"))
const capabilities = (config: Config): Capability[] => config.app.security.capabilities.map(c => typeof c === "string" ? JSON.parse(read(`capabilities/${c === "desktop-capability" ? "desktop" : c}.json`)) : c)

describe("desktop native OAuth security configuration", () => {
  it.each([production, development])("keeps raw event, clipboard, store, and deep-link IPC disabled across all capabilities", config => {
    const merged = capabilities(config)
    const isProduction = config === production
    const lifecycleIdentifier = isProduction ? "window-lifecycle-mobile" : "window-lifecycle-dev"
    const lifecycle = merged.filter(c => c.identifier === lifecycleIdentifier)
    expect(lifecycle).toHaveLength(1)
    expect(lifecycle[0]).toMatchObject({
      windows: ["main"],
      platforms: isProduction ? ["android", "iOS"] : ["linux", "macOS", "windows", "android", "iOS"],
      local: !isProduction,
      remote: { urls: [isProduction ? "https://alook.ai" : "http://localhost:3000"] },
      permissions: ["window-lifecycle"],
    })
    expect(lifecycle[0]!.webviews ?? []).toEqual([])
    if (isProduction) {
      const desktopLifecycle = merged.filter(c => c.identifier === "window-lifecycle")
      expect(desktopLifecycle).toHaveLength(1)
      expect(desktopLifecycle[0]).toMatchObject({
        windows: ["main"],
        platforms: ["linux", "macOS", "windows"],
        local: false,
        remote: { urls: ["https://alook.ai"] },
        permissions: ["window-lifecycle"],
      })
    }
    for (const capability of merged) {
      for (const permission of capability.permissions.map(p => typeof p === "string" ? p : p.identifier)) {
        expect(permission).not.toMatch(/^(?:core:default$|core:event:|clipboard-manager:|deep-link:|store:)/)
      }
    }
    const oauth = merged.find(c => c.permissions.includes("native-oauth"))!
    expect(config.build.frontendDist).toBe(isProduction ? "alook-recovery://localhost/bootstrap" : "http://localhost:3000")
    expect(oauth.windows).toEqual(["main"])
    expect(oauth.platforms).toEqual(expect.arrayContaining(["linux", "macOS", "windows"]))
    expect(oauth.remote?.urls).toEqual(isProduction ? ["https://alook.ai"] : ["http://localhost:3000"])
    expect(oauth.local).toBe(!isProduction)
  })
  it("requires explicit command ACL while preserving preexisting desktop custom commands", () => {
    const build = read("build.rs")
    const native = read("permissions/native-oauth.toml")
    const existing = read("permissions/desktop-commands.toml")
    const lifecycle = read("permissions/window-lifecycle.toml")
    const commands = ["snapshot", "listen", "unlisten", "prepare", "open_start", "pending_exchange", "reject_candidate", "finish", "cancel"]
    for (const command of commands) {
      expect(build).toContain(`"native_oauth_${command}"`)
      expect(native).toContain(`"native_oauth_${command}"`)
    }
    expect(native).toContain(`commands.allow = [${commands.map(command => `"native_oauth_${command}"`).join(", ")}]`)
    for (const command of ["daemon_runtime_capability", "daemon_pair", "set_window_theme", "close_splashscreen", "desktop_clipboard_write_image", "desktop_zoom_shortcut"]) {
      expect(build).toContain(`"${command}"`)
      expect(existing).toContain(`"${command}"`)
    }
    for (const command of ["window_lifecycle_listen", "window_lifecycle_unlisten"]) {
      expect(build).toContain(`"${command}"`)
      expect(lifecycle).toContain(`"${command}"`)
    }
    expect(capabilities(production).find(c => c.identifier === "desktop-capability")?.permissions).toContain("desktop-commands")
  })
  it("preserves the desktop-only scheme and ordered single-instance intake", () => {
    expect(production.plugins?.["deep-link"]).toMatchObject({ desktop: { schemes: ["ai.alook.desktop"] } })
    const source = read("src/lib.rs")
    expect(source.indexOf("tauri_plugin_single_instance::init")).toBeLessThan(source.indexOf("tauri_plugin_deep_link::init"))
    expect(source.indexOf("tauri_plugin_deep_link::init")).toBeLessThan(source.indexOf("tauri_plugin_opener::init"))
    expect(read("Cargo.toml")).toContain('tauri-plugin-single-instance = { version = "2", features = ["deep-link"] }')
    const runtime = read("src/native_oauth_runtime.rs")
    expect(runtime.indexOf(".on_open_url(")).toBeLessThan(runtime.indexOf(".get_current()"))
    expect(runtime).toContain('#[cfg(target_os = "linux")]')
    expect(runtime).toContain(".register_all()")
    expect(runtime).toContain("channel.send(signal)")
    expect(runtime).toContain("NativeOauthSignal::CandidateReady")
    expect(runtime).toContain("NativeOauthSignal::WindowResumed")
    expect(runtime).not.toContain("state: tauri::State<'_, NativeOauthState>")
    expect(source).toContain("PageLoadEvent::Started")
    expect(source).toContain("WindowEvent::Destroyed")
    expect(source).toContain("tauri::WindowEvent::Focused(true)")
    expect(source).not.toContain("tauri::RunEvent::Resumed")
    expect(runtime).toContain("use crate::native_command_guard::guard;")
    expect(runtime).not.toContain('label == "main"')
    const guard = read("src/native_command_guard.rs")
    const appOrigin = read("src/app_origin.rs")
    expect(guard).toContain('label == "main"')
    expect(guard).toContain("crate::app_origin::is_trusted_app_origin(url, development)")
    expect(guard).toContain("accepts_only_the_main_window_and_exact_origin")
    expect(appOrigin).toContain('pub(crate) const PRODUCTION_ORIGIN: &str = "https://alook.ai";')
    expect(appOrigin).toContain('pub(crate) const PRODUCTION_HOST: &str = "alook.ai";')
    expect(appOrigin).toContain('pub(crate) const DEV_ORIGIN: &str = "http://localhost:3000";')
    expect(appOrigin).toContain("url.host_str() == Some(PRODUCTION_HOST)")
    expect(appOrigin).toContain("url.port().is_none()")
    expect(appOrigin).toContain("url.port() == Some(dev_port)")
    expect(appOrigin).toContain("url.username().is_empty()")
    expect(appOrigin).toContain("url.password().is_none()")
  })
})
