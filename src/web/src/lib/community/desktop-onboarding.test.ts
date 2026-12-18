import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { machineResourceFixture } from "@/test/community-resource-fixtures"
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
} from "./account-local-storage"
import {
  DESKTOP_ONBOARDING_COMPLETED_PREFIX,
  DESKTOP_ONBOARDING_SETUP_PROMPT,
  desktopOnboardingCompletedKey,
  extractHealthyDesktopAgents,
  formatDesktopAgentLabel,
  isDesktopOnboardingCompleted,
  markDesktopOnboardingCompleted,
  resolveDesktopOnboardingConnectProgress,
  resolveDesktopOnboardingConnectStage,
} from "./desktop-onboarding"

describe("desktop-onboarding storage and prompt", () => {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = new Map()
    vi.unstubAllGlobals()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      get length() {
        return backing.size
      },
      key: vi.fn((index: number) => Array.from(backing.keys())[index] ?? null),
      getItem: vi.fn((key: string) => backing.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        backing.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        backing.delete(key)
      }),
    })
    clearAccountLocalStorage()
  })

  afterEach(() => {
    clearAccountLocalStorage()
    vi.unstubAllGlobals()
  })

  it("matches the approved first-turn setup prompt verbatim", () => {
    expect(DESKTOP_ONBOARDING_SETUP_PROMPT).toBe(
      "I'm new to Alook. Briefly explain what Alook can do for me and what we can set up together right here, then ask one quick question to get started.",
    )
  })

  it("isolates completion state per account, fails closed on empty id, and clears on logout/switch", () => {
    expect(desktopOnboardingCompletedKey("user-1")).toBe(
      `${DESKTOP_ONBOARDING_COMPLETED_PREFIX}user-1`,
    )
    expect(isDesktopOnboardingCompleted("")).toBe(true)
    markDesktopOnboardingCompleted("")
    expect(backing.size).toBe(0)

    expect(isDesktopOnboardingCompleted("user-1")).toBe(false)
    expect(isDesktopOnboardingCompleted("user-2")).toBe(false)

    bindAccountLocalStorageOwner("user-1")
    markDesktopOnboardingCompleted("user-1")
    expect(isDesktopOnboardingCompleted("user-1")).toBe(true)
    expect(isDesktopOnboardingCompleted("user-2")).toBe(false)

    clearAccountLocalStorage("user-1")
    expect(isDesktopOnboardingCompleted("user-1")).toBe(false)

    bindAccountLocalStorageOwner("user-1")
    markDesktopOnboardingCompleted("user-1")
    bindAccountLocalStorageOwner("user-2")
    expect(isDesktopOnboardingCompleted("user-1")).toBe(false)
    expect(isDesktopOnboardingCompleted("user-2")).toBe(false)
  })
})

describe("formatDesktopAgentLabel and extractHealthyDesktopAgents", () => {
  it("formats known agent runtimes and disambiguates codex-app only when codex-cli is present", () => {
    expect(formatDesktopAgentLabel("claude", ["claude"])).toBe("Claude Code")
    expect(formatDesktopAgentLabel("codex", ["codex"])).toBe("Codex")
    expect(formatDesktopAgentLabel("codex-app", ["claude", "codex-app"])).toBe("Codex")
    expect(formatDesktopAgentLabel("codex-app", ["codex-app", "codex-cli"])).toBe("Codex App")
    expect(formatDesktopAgentLabel("codex-cli", ["codex-app", "codex-cli"])).toBe("Codex CLI")
    expect(formatDesktopAgentLabel("gemini", ["gemini"])).toBe("Gemini")
    expect(formatDesktopAgentLabel("antigravity", ["antigravity"])).toBe("Antigravity")
    expect(formatDesktopAgentLabel("agy", ["agy"])).toBe("Antigravity CLI")
    expect(formatDesktopAgentLabel("opencode", ["opencode"])).toBe("OpenCode")
    expect(formatDesktopAgentLabel("cursor", ["cursor"])).toBe("Cursor")
    expect(formatDesktopAgentLabel("cursor-sdk", ["cursor-sdk"])).toBe("Cursor SDK")
    expect(formatDesktopAgentLabel("custom-agent", ["custom-agent"])).toBe("custom-agent")
  })

  it("extracts only healthy runtimes with formatted labels and defaultModelId", () => {
    expect(extractHealthyDesktopAgents(null)).toEqual([])
    expect(extractHealthyDesktopAgents(undefined)).toEqual([])

    const machine = machineResourceFixture({
      id: "machine-1",
      status: "online",
      availableRuntimes: [
        {
          id: "claude",
          status: "healthy",
          reasoning: {
            updateMode: "unsupported",
            defaultModelId: "claude-sonnet-4-6",
            models: [{ id: "claude-sonnet-4-6", supportedReasoningEfforts: [] }],
          },
        },
        {
          id: "codex-app",
          status: "healthy",
        },
        {
          id: "codex-cli",
          status: "unhealthy",
        },
        {
          id: "opencode",
          status: "healthy",
          reasoning: {
            updateMode: "unsupported",
            defaultModelId: "openai/gpt-5",
            models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
          },
        },
      ],
    })

    expect(extractHealthyDesktopAgents(machine)).toEqual([
      { id: "claude", label: "Claude Code", defaultModelId: "claude-sonnet-4-6" },
      { id: "codex-app", label: "Codex", defaultModelId: null },
      { id: "opencode", label: "OpenCode", defaultModelId: "openai/gpt-5" },
    ])

    const withBothCodex = machineResourceFixture({
      id: "machine-2",
      status: "online",
      availableRuntimes: [
        { id: "codex-app", status: "healthy" },
        { id: "codex-cli", status: "healthy" },
      ],
    })
    expect(extractHealthyDesktopAgents(withBothCodex)).toEqual([
      { id: "codex-app", label: "Codex App", defaultModelId: null },
      { id: "codex-cli", label: "Codex CLI", defaultModelId: null },
    ])

    const explicitModelFallback = machineResourceFixture({
      id: "machine-3",
      status: "online",
      availableRuntimes: [
        {
          id: "opencode",
          status: "healthy",
          reasoning: {
            updateMode: "unsupported",
            models: [
              { id: "openai/gpt-5", supportedReasoningEfforts: [] },
              { id: "anthropic/claude-sonnet-4-6", supportedReasoningEfforts: [] },
            ],
          },
        },
        {
          id: "pi-durable",
          status: "healthy",
          reasoning: {
            updateMode: "unsupported",
            models: [{ id: "anthropic/claude-sonnet-4-6", supportedReasoningEfforts: [] }],
          },
        },
        {
          id: "cursor-sdk",
          status: "healthy",
          reasoning: {
            updateMode: "unsupported",
            models: [],
          },
        },
      ],
    })
    expect(extractHealthyDesktopAgents(explicitModelFallback)).toEqual([
      { id: "opencode", label: "OpenCode", defaultModelId: "openai/gpt-5" },
      { id: "pi-durable", label: "Pi Durable", defaultModelId: "anthropic/claude-sonnet-4-6" },
      { id: "cursor-sdk", label: "Cursor SDK", defaultModelId: null },
    ])
  })
})

describe("resolveDesktopOnboardingConnectProgress and stage", () => {
  it("maps runtime check, elapsed connecting milestones, and started state monotonically without hitting 1.0", () => {
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: true, started: false, elapsedSec: 0 })).toBe(0.15)
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: false, started: false, elapsedSec: 0 })).toBe(0.22)
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: false, started: false, elapsedSec: 5 })).toBe(0.4)
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: false, started: false, elapsedSec: 10 })).toBe(0.56)
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: false, started: false, elapsedSec: 20 })).toBe(0.72)
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: false, started: false, elapsedSec: 30 })).toBe(0.8)
    expect(resolveDesktopOnboardingConnectProgress({ checkingRuntime: false, started: true, elapsedSec: 10 })).toBe(0.88)

    expect(resolveDesktopOnboardingConnectStage(0)).toBe("initial")
    expect(resolveDesktopOnboardingConnectStage(9)).toBe("initial")
    expect(resolveDesktopOnboardingConnectStage(10)).toBe("calm")
    expect(resolveDesktopOnboardingConnectStage(19)).toBe("calm")
    expect(resolveDesktopOnboardingConnectStage(20)).toBe("patient")
    expect(resolveDesktopOnboardingConnectStage(29)).toBe("patient")
    expect(resolveDesktopOnboardingConnectStage(30)).toBe("skip-ready")
  })
})
