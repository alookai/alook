import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { machineResourceFixture } from "@/test/community-resource-fixtures"
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
} from "./account-local-storage"
import {
  DESKTOP_ONBOARDING_COMPLETED_PREFIX,
  DesktopOnboardingButlerError,
  MANUAL_BUTLER_BIO,
  MANUAL_BUTLER_WAKE_PROMPT,
  desktopOnboardingCompletedKey,
  extractHealthyDesktopAgents,
  formatDesktopAgentLabel,
  initializeDesktopOnboardingButler,
  isDesktopOnboardingCompleted,
  markDesktopOnboardingCompleted,
  resolveDesktopOnboardingConnectErrorCode,
  resolveDesktopOnboardingConnectProgress,
  resolveDesktopOnboardingConnectStage,
  trackDesktopOnboardingEvent,
} from "./desktop-onboarding"
import { randomBotName } from "./bots/bot-random-name"
import * as analyticsFoundation from "@/lib/analytics-foundation"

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

  it("restores pre-#2233 butler bio, wake prompt, and capitalized randomBotName helper", () => {
    expect(MANUAL_BUTLER_BIO).toContain("Your personal Alook butler")
    expect(MANUAL_BUTLER_WAKE_PROMPT).toContain("I just set you up as my first Alook butler.")
    const name = randomBotName()
    expect(name.length).toBeGreaterThan(0)
    expect(name[0]).toBe(name[0]!.toUpperCase())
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

describe("initializeDesktopOnboardingButler", () => {
  it("reuses created.dmId directly with greet:false, allowRemoteMachines:true, and idempotent wake nonce", async () => {
    const checkpoints: Array<{ botId?: string; dmChannelId?: string }> = []
    const createBot = vi.fn().mockResolvedValue({ bot: { id: "bot_1" }, dmId: "dm_1" })
    const openDm = vi.fn()
    const sendWake = vi.fn().mockResolvedValue({ message: { id: "msg_1" } })

    const res = await initializeDesktopOnboardingButler({
      machineId: "cm_1",
      runtime: "claude",
      model: null,
      onCheckpoint: (cp) => checkpoints.push(cp),
      createBot,
      openDm,
      sendWake,
    })

    expect(res).toEqual({ botId: "bot_1", dmChannelId: "dm_1" })
    expect(createBot).toHaveBeenCalledWith(expect.objectContaining({
      description: MANUAL_BUTLER_BIO,
      machineId: "cm_1",
      runtime: "claude",
      allowRemoteMachines: true,
      greet: false,
      image: expect.stringMatching(/^avatar:beam:/),
    }))
    expect(createBot.mock.calls[0]![0]).not.toHaveProperty("model")
    expect(openDm).not.toHaveBeenCalled()
    expect(sendWake).toHaveBeenCalledWith("dm_1", {
      content: MANUAL_BUTLER_WAKE_PROMPT,
      nonce: "onboard-butler-wake:bot_1",
    })
    expect(checkpoints).toEqual([{ botId: "bot_1", dmChannelId: "dm_1" }])
  })

  it("falls back to openDm when created.dmId is null, resumes from checkpoint on Step 3 retry, and aborts cleanly", async () => {
    let saved: { botId?: string; dmChannelId?: string } = {}
    const createBot = vi.fn().mockResolvedValue({ bot: { id: "bot_2" }, dmId: null })
    const openDm = vi.fn().mockResolvedValue("dm_fallback")
    const sendWake = vi.fn()
      .mockRejectedValueOnce(new Error("wake 503"))
      .mockResolvedValueOnce({ message: { id: "msg_2" } })

    await expect(
      initializeDesktopOnboardingButler({
        machineId: "cm_2",
        runtime: "opencode",
        model: "openai/gpt-5",
        checkpoint: saved,
        onCheckpoint: (cp) => { saved = cp },
        createBot,
        openDm,
        sendWake,
      }),
    ).rejects.toMatchObject({ name: "DesktopOnboardingButlerError", step: "send_wake" })

    expect(createBot).toHaveBeenCalledWith(expect.objectContaining({ model: "openai/gpt-5" }))
    expect(saved).toEqual({ botId: "bot_2", dmChannelId: "dm_fallback" })

    const retryRes = await initializeDesktopOnboardingButler({
      machineId: "cm_2",
      runtime: "opencode",
      model: "openai/gpt-5",
      checkpoint: saved,
      onCheckpoint: (cp) => { saved = cp },
      createBot,
      openDm,
      sendWake,
    })
    expect(retryRes).toEqual({ botId: "bot_2", dmChannelId: "dm_fallback" })
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(openDm).toHaveBeenCalledTimes(1)
    expect(sendWake).toHaveBeenCalledTimes(2)
    expect(sendWake).toHaveBeenLastCalledWith("dm_fallback", {
      content: MANUAL_BUTLER_WAKE_PROMPT,
      nonce: "onboard-butler-wake:bot_2",
    })

    // Step 2 openDm error wraps with step: "open_dm"
    await expect(
      initializeDesktopOnboardingButler({
        machineId: "cm_3",
        runtime: "claude",
        checkpoint: { botId: "bot_3" },
        createBot: vi.fn(),
        openDm: vi.fn().mockRejectedValue(new Error("dm boom")),
        sendWake: vi.fn(),
      }),
    ).rejects.toBeInstanceOf(DesktopOnboardingButlerError)

    // Aborted mid-flight returns null without throwing
    let aborted = false
    const abortRes = await initializeDesktopOnboardingButler({
      machineId: "cm_4",
      runtime: "claude",
      createBot: vi.fn().mockImplementation(async () => {
        aborted = true
        return { bot: { id: "bot_4" }, dmId: "dm_4" }
      }),
      openDm: vi.fn(),
      sendWake: vi.fn(),
      isAborted: () => aborted,
    })
    expect(abortRes).toBeNull()
  })
})

describe("desktop-onboarding WAE funnel signals", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("classifies connect error states in strict priority order", () => {
    const base = {
      online: true,
      hadConnectedMachine: false,
      connecting: false,
      checkingRuntime: false,
      runtimeAvailable: true,
      launchError: null,
      connectTimedOut: false,
      connectSilentError: null,
    }
    expect(resolveDesktopOnboardingConnectErrorCode(base)).toBeNull()
    expect(resolveDesktopOnboardingConnectErrorCode({ ...base, online: false, launchError: "boom" })).toBe("offline")
    expect(resolveDesktopOnboardingConnectErrorCode({ ...base, hadConnectedMachine: true })).toBe("connection_lost")
    expect(resolveDesktopOnboardingConnectErrorCode({ ...base, runtimeAvailable: false })).toBe("runtime_unavailable")
    expect(resolveDesktopOnboardingConnectErrorCode({ ...base, launchError: "boom" })).toBe("launch_failed")
    expect(resolveDesktopOnboardingConnectErrorCode({ ...base, connectTimedOut: true })).toBe("timeout")
    expect(resolveDesktopOnboardingConnectErrorCode({ ...base, connectSilentError: "aborted" })).toBe("launch_failed")
  })

  it("emits lifecycle desktop.onboarding events and sanitizes invalid runtime slugs", () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})

    trackDesktopOnboardingEvent({ stage: "setup_prompt", outcome: "ok", target: "INVALID SLUG!!", durationMs: 42 })
    expect(trackSpy).toHaveBeenLastCalledWith({
      kind: "lifecycle",
      name: "desktop.onboarding",
      surface: "setup_prompt",
      target: "unknown",
      outcome: "ok",
      errorCode: undefined,
      durationMs: 42,
      value: undefined,
    })
  })
})
