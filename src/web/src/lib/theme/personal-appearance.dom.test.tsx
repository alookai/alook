import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { IMMUTABLE_THEME_TOKENS, THEME_PALETTE_PRESET_IDS } from "@alook/shared/server-theme"
import {
  buildCleanWarmBodyClassBootstrapScript,
  buildThemePackBootstrapScript,
} from "./registry-core"

const themePackBootstrapScript = buildThemePackBootstrapScript()
const cleanWarmBodyClassBootstrapScript = buildCleanWarmBodyClassBootstrapScript()
import {
  PERSONAL_APPEARANCE_STORAGE_KEY,
  PERSONAL_PRESET_ATTR,
  PERSONAL_STYLE_ATTR,
  THEME_SWITCHING_ATTR,
  readPersonalAppearance,
  resetPersonalAppearanceCacheForTest,
  triggerThemeSwitchTransitionGuard,
} from "./personal-appearance"
import {
  PERSONAL_PALETTE_SPECIMENS,
  buildPersonalAppearanceCache,
  compilePersonalPresetInlineStyle,
  updatePersonalAppearance,
} from "./personal-appearance-compiler"
import { createThemeScope, getThemeScopeDomProps } from "./pack-contract"
import {
  PersonalAppearanceRootSync,
  resolveEffectiveServerThemePolicy,
  resolveServerThemeScope,
  setServerThemeOptOut,
  useServerThemeScope,
  useShellThemeScope,
} from "./theme-scope"
import { ThemePackProvider } from "./theme-context"
import { THEME_PACK_CHANGE_EVENT } from "./registry"
import {
  holdThemeSwitchGuardForTransition,
  releaseThemeSwitchGuardForTransition,
} from "./theme-switch-guard"

vi.mock("next/navigation", () => ({ usePathname: () => "/brand-visual" }))
vi.mock("next-themes", () => ({ useTheme: () => ({ theme: "light", resolvedTheme: "light", systemTheme: "light" }) }))

describe("M2-A personal appearance, zero-FOUC bootstrap, and global server-theme policy", () => {
  beforeEach(() => {
    window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
    resetPersonalAppearanceCacheForTest()
    document.documentElement.removeAttribute(PERSONAL_STYLE_ATTR)
    document.documentElement.removeAttribute(PERSONAL_PRESET_ATTR)
    document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
    document.body.className = "alook-tn"
  })

  afterEach(() => {
    window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
    resetPersonalAppearanceCacheForTest()
    document.documentElement.removeAttribute(PERSONAL_STYLE_ATTR)
    document.documentElement.removeAttribute(PERSONAL_PRESET_ATTR)
    document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
    document.body.className = ""
  })

  it("aligns the 6 specimen cards AL-01..AL-06 with M1-A presets and strips all immutable safety tokens", () => {
    expect(PERSONAL_PALETTE_SPECIMENS.map((s) => s.id)).toEqual([...THEME_PALETTE_PRESET_IDS])
    expect(PERSONAL_PALETTE_SPECIMENS.map((s) => s.code)).toEqual([
      "AL-01",
      "AL-02",
      "AL-03",
      "AL-04",
      "AL-05",
      "AL-06",
    ])
    for (const id of THEME_PALETTE_PRESET_IDS) {
      for (const mode of ["light", "dark"] as const) {
        const vars = compilePersonalPresetInlineStyle(id, mode, "technostalgia")
        if (id === "cobalt") {
          expect(vars).toBeUndefined()
          continue
        }
        expect(vars?.["--primary"]).toBeTruthy()
        for (const forbidden of IMMUTABLE_THEME_TOKENS) {
          expect(vars?.[forbidden]).toBeUndefined()
        }
      }
    }
    const cleanCobaltLight = compilePersonalPresetInlineStyle("cobalt", "light", "clean-warm")
    expect(cleanCobaltLight?.["--primary"]).toBeTruthy()
    expect(cleanCobaltLight?.["--background"]).toBeUndefined()
  })

  it("applies pre-paint clean-warm & preset vars on /c while filtering immutable tokens and skipping public routes", () => {
    const cache = buildPersonalAppearanceCache("clean-warm", "terracotta")
    expect(cache).toBeDefined()
    const forgedPayload = JSON.stringify({
      stylePack: "clean-warm",
      preset: "terracotta",
      serverPolicy: "accent-only",
      cache: {
        bg: cache!.bg,
        vars: {
          light: {
            ...cache!.vars.light,
            "--destructive": "#00ff00",
            "--status-online": "#ff0000",
          },
          dark: cache!.vars.dark,
        },
      },
    })

    const runBootstrap = (pathname: string) => {
      const attrs = new Map<string, string>()
      const props = new Map<string, string>()
      const root = {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        classList: { add: () => {}, remove: () => {}, contains: () => false },
        style: {
          setProperty: (k: string, v: string) => props.set(k, v),
          colorScheme: "",
          backgroundColor: "",
        },
        appendChild: () => {},
      }
      const bodyClasses = new Set<string>(["alook-tn"])
      const doc = {
        documentElement: root,
        body: {
          classList: {
            remove: (cls: string) => bodyClasses.delete(cls),
            contains: (cls: string) => bodyClasses.has(cls),
          },
        },
        head: root,
        querySelectorAll: () => [],
        createElement: () => ({ name: "", content: "" }),
      }
      const storage = {
        getItem: (key: string) => {
          if (key === PERSONAL_APPEARANCE_STORAGE_KEY) return forgedPayload
          if (key === "theme") return "light"
          return null
        },
      }
      new Function("location", "document", "localStorage", "window", themePackBootstrapScript)(
        { pathname, search: "" },
        doc,
        storage,
        {},
      )
      new Function("document", cleanWarmBodyClassBootstrapScript)(doc)
      return { attrs, props, bodyClasses }
    }

    const appRun = runBootstrap("/c/alook/general")
    expect(appRun.attrs.get(PERSONAL_STYLE_ATTR)).toBe("clean-warm")
    expect(appRun.attrs.get(PERSONAL_PRESET_ATTR)).toBe("terracotta")
    expect(appRun.bodyClasses.has("alook-tn")).toBe(false)
    expect(appRun.props.get("--primary")).toBe(cache!.vars.light["--primary"])
    expect(appRun.props.get("--app-startup-background")).toBe(cache!.bg.light)
    expect(appRun.props.has("--destructive")).toBe(false)
    expect(appRun.props.has("--status-online")).toBe(false)

    const signInRun = runBootstrap("/sign-in")
    expect(signInRun.attrs.get(PERSONAL_STYLE_ATTR)).toBeUndefined()
    expect(signInRun.attrs.get(PERSONAL_PRESET_ATTR)).toBeUndefined()
    expect(signInRun.bodyClasses.has("alook-tn")).toBe(true)
    expect(signInRun.props.has("--primary")).toBe(false)
  })

  it("omits alook-tn class for clean-warm scopes and reflects stylePack + preset in revisionKey & DOM props", () => {
    const scope = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "light",
      stylePack: "clean-warm",
      preset: "matcha",
      inlineStyle: compilePersonalPresetInlineStyle("matcha", "light", "clean-warm"),
    })
    expect(scope.className).toBe("")
    expect(scope.revisionKey).toContain(":clean-warm:matcha:")
    const domProps = getThemeScopeDomProps(scope)
    expect(domProps[PERSONAL_STYLE_ATTR]).toBe("clean-warm")
    expect(domProps[PERSONAL_PRESET_ATTR]).toBe("matcha")
    expect(domProps.className).toBe("")
  })

  it("enforces follow, accent-only, and personal-only global server-theme policies with per-server opt-out compatibility", () => {
    const personalInline = compilePersonalPresetInlineStyle("amber", "light", "clean-warm")

    expect(resolveEffectiveServerThemePolicy("follow", false)).toBe("follow")
    expect(resolveEffectiveServerThemePolicy("follow", true)).toBe("personal-only")
    expect(resolveEffectiveServerThemePolicy("accent-only", false)).toBe("accent-only")
    expect(resolveEffectiveServerThemePolicy("accent-only", true)).toBe("personal-only")
    expect(resolveEffectiveServerThemePolicy("personal-only", false)).toBe("personal-only")

    const personalOnlyScope = resolveServerThemeScope({
      serverId: "srv-1",
      serverThemeRaw: "festive-lights",
      serverPolicy: "personal-only",
      shellPackId: "technostalgia",
      shellMode: "light",
      shellStylePack: "clean-warm",
      shellPreset: "amber",
      shellInlineStyle: personalInline,
    })
    expect(personalOnlyScope.packId).toBe("technostalgia")
    expect(personalOnlyScope.stylePack).toBe("clean-warm")
    expect(personalOnlyScope.preset).toBe("amber")
    expect(personalOnlyScope.degradedToAccentOnly).toBe(false)
    expect(personalOnlyScope.inlineStyle).toEqual(personalInline)

    const accentOnlyDarkScope = resolveServerThemeScope({
      serverId: "srv-1",
      serverThemeRaw: "festive-lights",
      serverPolicy: "accent-only",
      shellPackId: "technostalgia",
      shellMode: "dark",
      shellStylePack: "clean-warm",
      shellPreset: "amber",
      shellInlineStyle: compilePersonalPresetInlineStyle("amber", "dark", "clean-warm"),
    })
    expect(accentOnlyDarkScope.packId).toBe("technostalgia")
    expect(accentOnlyDarkScope.mode).toBe("dark")
    expect(accentOnlyDarkScope.stylePack).toBe("clean-warm")
    expect(accentOnlyDarkScope.degradedToAccentOnly).toBe(true)
    expect(accentOnlyDarkScope.sourcePackId).toBe("festive-lights")
    expect(accentOnlyDarkScope.inlineStyle?.["--primary"]).toBeTruthy()
    expect(accentOnlyDarkScope.inlineStyle?.["--background"]).toBe(
      compilePersonalPresetInlineStyle("amber", "dark", "clean-warm")?.["--background"],
    )

    // Explicit "technostalgia" server theme with no token overrides preserves the user's personal preset
    const explicitDefaultPackScope = resolveServerThemeScope({
      serverId: "srv-default",
      serverThemeRaw: "technostalgia",
      serverPolicy: "follow",
      shellPackId: "technostalgia",
      shellMode: "light",
      shellStylePack: "clean-warm",
      shellPreset: "amber",
      shellInlineStyle: personalInline,
    })
    expect(explicitDefaultPackScope.inlineStyle).toEqual(personalInline)
    expect(explicitDefaultPackScope.stylePack).toBe("clean-warm")

    // Server forcing opposite polarity does NOT inherit light personal shellInlineStyle
    const forcedDarkTechnostalgiaScope = resolveServerThemeScope({
      serverId: "srv-dark-tn",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" }),
      serverPolicy: "follow",
      shellPackId: "technostalgia",
      shellMode: "light",
      shellStylePack: "clean-warm",
      shellPreset: "amber",
      shellInlineStyle: personalInline,
    })
    expect(forcedDarkTechnostalgiaScope.mode).toBe("dark")
    expect(forcedDarkTechnostalgiaScope.inlineStyle).toBeUndefined()

    // Server with explicit custom palette uses its own compiled tokens instead of shellInlineStyle
    const customServerPaletteScope = resolveServerThemeScope({
      serverId: "srv-plum",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "technostalgia", preset: "plum" }),
      serverPolicy: "follow",
      shellPackId: "technostalgia",
      shellMode: "light",
      shellStylePack: "clean-warm",
      shellPreset: "amber",
      shellInlineStyle: personalInline,
    })
    expect(customServerPaletteScope.inlineStyle?.["--primary"]).toBeTruthy()
    expect(customServerPaletteScope.inlineStyle?.["--primary"]).not.toBe(personalInline?.["--primary"])
  })

  it("ignores previously stored localStorage serverPolicy at runtime in useServerThemeScope while preserving per-server opt-out", () => {
    window.localStorage.setItem(
      PERSONAL_APPEARANCE_STORAGE_KEY,
      JSON.stringify({ stylePack: "clean-warm", preset: "terracotta", serverPolicy: "personal-only" }),
    )
    resetPersonalAppearanceCacheForTest()

    const observed: { current: ReturnType<typeof useServerThemeScope> } = { current: null }
    function ServerScopeProbe() {
      observed.current = useServerThemeScope("srv-runtime-follow", "festive-lights")
      return null
    }

    const view = render(
      <ThemePackProvider forcedPackId="technostalgia">
        <ServerScopeProbe />
      </ThemePackProvider>,
    )
    expect(readPersonalAppearance().serverPolicy).toBe("personal-only")
    expect(observed.current?.packId).toBe("festive-lights")
    expect(observed.current?.degradedToAccentOnly).toBe(false)

    // Per-server opt-out still overrides to personal theme cleanly.
    act(() => {
      setServerThemeOptOut("srv-runtime-follow", true)
    })
    expect(observed.current).toBeNull()
    act(() => {
      setServerThemeOptOut("srv-runtime-follow", false)
    })
    view.unmount()
  })

  it("preserves --community-shell-prepaint-* vars on <html> and prevents useShellThemeScope from wiping PersonalAppearanceRootSync vars", () => {
    const root = document.documentElement
    root.style.setProperty("--community-shell-prepaint-sidebar-width", "264px")
    root.style.setProperty("--community-shell-prepaint-user-bar-width", "312px")
    root.style.setProperty("--primary", "#b85233")

    function ShellProbe() {
      useShellThemeScope()
      return null
    }

    try {
      // Scoped /c mount (no PersonalAppearanceRootSync): clears bootstrap --primary, preserves prepaint geometry vars
      const scopedView = render(
        <ThemePackProvider forcedPackId="technostalgia">
          <ShellProbe />
        </ThemePackProvider>,
      )
      expect(root.style.getPropertyValue("--primary")).toBe("")
      expect(root.style.getPropertyValue("--community-shell-prepaint-sidebar-width")).toBe("264px")
      expect(root.style.getPropertyValue("--community-shell-prepaint-user-bar-width")).toBe("312px")
      scopedView.unmount()

      // /brand-visual mount (PersonalAppearanceRootSync + nested useShellThemeScope): keeps root preset vars intact
      updatePersonalAppearance({ stylePack: "clean-warm", preset: "terracotta" })
      const expectedPrimary = compilePersonalPresetInlineStyle("terracotta", "light", "clean-warm")?.["--primary"]
      const rootSyncView = render(
        <ThemePackProvider forcedPackId="technostalgia">
          <PersonalAppearanceRootSync />
          <ShellProbe />
        </ThemePackProvider>,
      )
      expect(root.style.getPropertyValue("--primary")).toBe(expectedPrimary)
      expect(root.style.getPropertyValue("--community-shell-prepaint-sidebar-width")).toBe("264px")
      expect(root.style.getPropertyValue("--community-shell-prepaint-user-bar-width")).toBe("312px")
      rootSyncView.unmount()
    } finally {
      root.style.removeProperty("--community-shell-prepaint-sidebar-width")
      root.style.removeProperty("--community-shell-prepaint-user-bar-width")
      root.style.removeProperty("--primary")
    }
  })

  it("emits THEME_PACK_CHANGE_EVENT and clears 1-frame data-theme-switching after double rAF", () => {
    const events: Event[] = []
    const onPackChange = (e: Event) => events.push(e)
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        rafQueue.push(cb)
        return rafQueue.length
      })
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    try {
      updatePersonalAppearance({ stylePack: "clean-warm", preset: "plum" })
      expect(readPersonalAppearance().stylePack).toBe("clean-warm")
      expect(readPersonalAppearance().preset).toBe("plum")
      expect(events).toHaveLength(1)
      expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

      triggerThemeSwitchTransitionGuard()
      expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
      const first = rafQueue.pop()
      first?.(16)
      expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
      const second = rafQueue.pop()
      second?.(32)
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    } finally {
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
      rafSpy.mockRestore()
    }
  })

  it("coordinates style/palette double-rAF guard with active View Transition holds without premature drop", () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id)
    })
    const flushNextRaf = () => {
      const entry = rafCallbacks.entries().next().value as [number, FrameRequestCallback] | undefined
      if (!entry) return
      rafCallbacks.delete(entry[0])
      entry[1](16)
    }

    try {
      // Hold guard for an active View Transition token, then trigger personal appearance update mid-VT
      holdThemeSwitchGuardForTransition(7)
      updatePersonalAppearance({ stylePack: "clean-warm", preset: "amber" })
      expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

      // Flushing double-rAF must not strip the active VT hold
      flushNextRaf()
      flushNextRaf()
      expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

      // Releasing stale token does nothing; releasing active token clears the attribute
      releaseThemeSwitchGuardForTransition(6)
      expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
      releaseThemeSwitchGuardForTransition(7)
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })
})
