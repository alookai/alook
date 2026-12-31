import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildBotErrorEmbed, buildBotMemoryUpdateEmbed } from "@alook/shared"
import { isValidAnalyticsSlug } from "@alook/shared/analytics"
import { machineResourceFixture } from "@/test/community-resource-fixtures"
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
} from "./account-local-storage"
import {
  DESKTOP_ONBOARDING_COMPLETED_PREFIX,
  DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS,
  DESKTOP_ONBOARDING_SETUP_REPLY_TTL_MS,
  DesktopOnboardingButlerError,
  getManualButlerBio,
  getManualButlerWakePrompt,
  clearDesktopOnboardingSetupReplies,
  desktopOnboardingCompletedKey,
  extractFailedDetectedDesktopAgents,
  extractHealthyDesktopAgents,
  formatDesktopAgentLabel,
  handleDesktopOnboardingBotAuditError,
  initializeDesktopOnboardingButler,
  isDesktopOnboardingCompleted,
  markDesktopOnboardingCompleted,
  observeDesktopOnboardingSetupReplyMessages,
  registerDesktopOnboardingSetupReply,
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
    expect(getManualButlerBio()).toContain("Your personal Alook butler")
    expect(getManualButlerWakePrompt()).toContain("Hi! You're my first Alook assistant.")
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
    expect(formatDesktopAgentLabel("cursor-sdk", ["cursor-sdk"])).toBe("Cursor (Built-in)")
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
      { id: "pi-durable", label: "Pi (Background)", defaultModelId: "anthropic/claude-sonnet-4-6" },
      { id: "cursor-sdk", label: "Cursor (Built-in)", defaultModelId: null },
    ])
  })

  it("extracts only detected-but-failed agents and ignores missing/not-installed errors", () => {
    expect(extractFailedDetectedDesktopAgents(null)).toEqual([])
    expect(extractFailedDetectedDesktopAgents(undefined)).toEqual([])

    const machine = machineResourceFixture({
      id: "machine-win-0rt",
      status: "online",
      availableRuntimes: [
        { id: "claude", status: "unhealthy", lastError: "not_on_path" },
        { id: "codex", status: "unhealthy", lastError: "not_installed" },
        { id: "cursor-sdk", status: "unhealthy", lastError: "sdk_not_installed" },
        { id: "gemini", status: "unhealthy", lastError: "ENOENT" },
        { id: "opencode", status: "unhealthy", lastError: "UNKNOWN_spawn_-4094_exe_direct" },
        { id: "codex-cli", status: "unhealthy", lastError: "1" },
        { id: "agy", status: "healthy" },
      ],
    })
    expect(extractFailedDetectedDesktopAgents(machine)).toEqual(["OpenCode", "Codex CLI"])

    const onlyMissing = machineResourceFixture({
      id: "machine-clean",
      status: "online",
      availableRuntimes: [
        { id: "claude", status: "unhealthy", lastError: "not_on_path" },
        { id: "opencode", status: "unhealthy" },
      ],
    })
    expect(extractFailedDetectedDesktopAgents(onlyMissing)).toEqual([])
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
    const sendWake = vi.fn().mockResolvedValue({ message: { id: "msg_1", seq: 7 } })

    const res = await initializeDesktopOnboardingButler({
      machineId: "cm_1",
      runtime: "claude",
      model: null,
      onCheckpoint: (cp) => checkpoints.push(cp),
      createBot,
      openDm,
      sendWake,
    })

    expect(res).toEqual({ botId: "bot_1", dmChannelId: "dm_1", promptMessageId: "msg_1", promptMessageSeq: 7 })
    expect(createBot).toHaveBeenCalledWith(expect.objectContaining({
      description: getManualButlerBio(),
      machineId: "cm_1",
      runtime: "claude",
      allowRemoteMachines: true,
      greet: false,
      image: expect.stringMatching(/^avatar:beam:/),
    }))
    expect(createBot.mock.calls[0]![0]).not.toHaveProperty("model")
    expect(openDm).not.toHaveBeenCalled()
    expect(sendWake).toHaveBeenCalledWith("dm_1", {
      content: getManualButlerWakePrompt(),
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
    expect(retryRes).toEqual({ botId: "bot_2", dmChannelId: "dm_fallback", promptMessageId: "msg_2", promptMessageSeq: null })
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(openDm).toHaveBeenCalledTimes(1)
    expect(sendWake).toHaveBeenCalledTimes(2)
    expect(sendWake).toHaveBeenLastCalledWith("dm_fallback", {
      content: getManualButlerWakePrompt(),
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
    clearDesktopOnboardingSetupReplies()
    vi.useRealTimers()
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

  it("completes setup_reply ok on first post-prompt bot DM reply, skips pre-prompt/system/deleted/memory-update messages, and deduplicates", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"))
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})

    registerDesktopOnboardingSetupReply({
      dmChannelId: "dm-ok",
      botId: "bot-1",
      runtime: "claude",
      promptMessageId: "msg-prompt",
      promptMessageSeq: 5,
    })

    vi.advanceTimersByTime(1_250)

    // Pre-prompt seq, prompt id, wrong author, system, deleted, and BotMemoryUpdate embed must all be ignored.
    expect(observeDesktopOnboardingSetupReplyMessages("dm-ok", [
      { id: "msg-old", seq: 4, authorId: "bot-1", type: "default" },
      { id: "msg-prompt", seq: 5, authorId: "bot-1", type: "default" },
      { id: "msg-human", seq: 6, authorId: "user-1", type: "default" },
      { id: "msg-sys", seq: 7, authorId: "bot-1", type: "system" },
      { id: "msg-del", seq: 8, authorId: "bot-1", type: "default", deletedAt: "2026-12-25T10:00:01.000Z" },
      {
        id: "msg-mem",
        seq: 9,
        authorId: "bot-1",
        type: "default",
        embeds: [buildBotMemoryUpdateEmbed({
          botId: "bot-1",
          occurredAt: "2026-12-25T10:00:01.000Z",
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
        })],
      },
    ])).toBe(false)
    expect(trackSpy).not.toHaveBeenCalled()

    // Real bot reply settles ok once; subsequent replies & timeout must not emit again.
    expect(observeDesktopOnboardingSetupReplyMessages("dm-ok", [
      { id: "msg-reply-1", seq: 10, authorId: "bot-1", type: "default" },
    ])).toBe(true)
    expect(trackSpy).toHaveBeenCalledTimes(1)
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "lifecycle",
      name: "desktop.onboarding",
      surface: "setup_reply",
      target: "claude",
      outcome: "ok",
      errorCode: undefined,
      durationMs: 1_250,
      value: undefined,
    })

    expect(observeDesktopOnboardingSetupReplyMessages("dm-ok", [
      { id: "msg-reply-2", seq: 11, authorId: "bot-1", type: "default" },
    ])).toBe(false)
    vi.advanceTimersByTime(DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS + 1_000)
    expect(trackSpy).toHaveBeenCalledTimes(1)
  })

  it("classifies DM BotErrorEmbed messages as setup_reply error with 0-PII finite errorCode instead of ok", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"))
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})

    registerDesktopOnboardingSetupReply({
      dmChannelId: "dm-err-card",
      botId: "bot-err",
      runtime: "codex-app",
      promptMessageSeq: 1,
    })

    vi.advanceTimersByTime(3_500)
    expect(observeDesktopOnboardingSetupReplyMessages("dm-err-card", [
      {
        id: "msg-err-1",
        seq: 2,
        authorId: "bot-err",
        type: "default",
        embeds: [buildBotErrorEmbed({
          botId: "bot-err",
          scope: "handshake_timeout",
          code: "handshake_timeout",
          message: "secret path /Users/alice/private timed out",
          model: "gpt-5.4",
          occurredAt: "2026-12-25T10:00:03.500Z",
        })],
      },
    ])).toBe(true)

    expect(trackSpy).toHaveBeenCalledTimes(1)
    const call = trackSpy.mock.calls[0]![0]
    expect(call).toEqual({
      kind: "lifecycle",
      name: "desktop.onboarding",
      surface: "setup_reply",
      target: "codex-app",
      outcome: "error",
      errorCode: "bot_handshake_timeout",
      durationMs: 3_500,
      value: undefined,
    })
    expect(isValidAnalyticsSlug(call.errorCode!)).toBe(true)
  })

  it("ignores transient and suppressed bot audit errors while failing immediately on actionable audit errors", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"))
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})

    registerDesktopOnboardingSetupReply({
      dmChannelId: "dm-audit-transient",
      botId: "bot-trans",
      runtime: "gemini",
      promptMessageSeq: 1,
    })

    // Transient & suppressed audit errors must NOT settle setup_reply.
    expect(handleDesktopOnboardingBotAuditError("bot-trans", {
      scope: "runtime",
      code: "codex.http_connection_failed",
      message: "HTTP 503 temporary overload",
      model: null,
    })).toBe(false)
    expect(handleDesktopOnboardingBotAuditError("bot-trans", {
      scope: "exit",
      code: "runtime_exit",
      message: "normal shutdown",
      model: null,
    })).toBe(false)
    expect(trackSpy).not.toHaveBeenCalled()

    // Malformed wire payload fails closed without settling.
    expect(handleDesktopOnboardingBotAuditError("bot-trans", { invalid: true })).toBe(false)
    expect(trackSpy).not.toHaveBeenCalled()

    // Succeeding reply after transient retry still settles ok.
    vi.advanceTimersByTime(2_000)
    expect(observeDesktopOnboardingSetupReplyMessages("dm-audit-transient", [
      { id: "msg-recovered", seq: 2, authorId: "bot-trans", type: "default" },
    ])).toBe(true)
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      surface: "setup_reply",
      target: "gemini",
      outcome: "ok",
      durationMs: 2_000,
    }))

    // Actionable audit error settles error immediately.
    trackSpy.mockClear()
    registerDesktopOnboardingSetupReply({
      dmChannelId: "dm-audit-actionable",
      botId: "bot-act",
      runtime: "codex-cli",
      promptMessageSeq: 1,
    })
    vi.advanceTimersByTime(900)
    expect(handleDesktopOnboardingBotAuditError("bot-act", {
      scope: "spawn",
      code: "runtime_not_available",
      message: "codex is not installed",
      model: null,
    })).toBe(true)
    expect(trackSpy).toHaveBeenCalledTimes(1)
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "lifecycle",
      name: "desktop.onboarding",
      surface: "setup_reply",
      target: "codex-cli",
      outcome: "error",
      errorCode: "bot_spawn_error",
      durationMs: 900,
      value: undefined,
    })
  })

  it("emits setup_reply timeout error after 180s and cancels pending entries + timers on account reset, bounded eviction, and TTL expiry", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"))
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})

    // 1. 180s timeout fires error once.
    registerDesktopOnboardingSetupReply({ dmChannelId: "dm-timeout", botId: "bot-t", runtime: "claude" })
    vi.advanceTimersByTime(DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS - 1)
    expect(trackSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(trackSpy).toHaveBeenCalledTimes(1)
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "lifecycle",
      name: "desktop.onboarding",
      surface: "setup_reply",
      target: "claude",
      outcome: "error",
      errorCode: "timeout",
      durationMs: DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS,
      value: undefined,
    })

    // 2. Account reset clears pending entry and cancels its timer.
    trackSpy.mockClear()
    registerDesktopOnboardingSetupReply({ dmChannelId: "dm-reset", botId: "bot-r", runtime: "claude" })
    clearDesktopOnboardingSetupReplies()
    vi.advanceTimersByTime(DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS + 5_000)
    expect(observeDesktopOnboardingSetupReplyMessages("dm-reset", [
      { id: "msg-late", seq: 2, authorId: "bot-r", type: "default" },
    ])).toBe(false)
    expect(trackSpy).not.toHaveBeenCalled()

    // 3. Bounded map (max 8) evicts oldest entry and cancels its timer.
    for (let i = 0; i < 9; i += 1) {
      registerDesktopOnboardingSetupReply({ dmChannelId: `dm-cap-${i}`, botId: `bot-${i}`, runtime: "claude" })
    }
    expect(observeDesktopOnboardingSetupReplyMessages("dm-cap-0", [
      { id: "msg-evicted", seq: 2, authorId: "bot-0", type: "default" },
    ])).toBe(false)
    expect(observeDesktopOnboardingSetupReplyMessages("dm-cap-8", [
      { id: "msg-kept", seq: 2, authorId: "bot-8", type: "default" },
    ])).toBe(true)
    expect(trackSpy).toHaveBeenCalledTimes(1)
    clearDesktopOnboardingSetupReplies()

    // 4. TTL expiry drops stale entry without emitting ok.
    trackSpy.mockClear()
    registerDesktopOnboardingSetupReply({
      dmChannelId: "dm-ttl",
      botId: "bot-ttl",
      runtime: "claude",
      timeoutMs: 0,
    })
    vi.advanceTimersByTime(DESKTOP_ONBOARDING_SETUP_REPLY_TTL_MS + 1_000)
    expect(observeDesktopOnboardingSetupReplyMessages("dm-ttl", [
      { id: "msg-stale", seq: 2, authorId: "bot-ttl", type: "default" },
    ])).toBe(false)
    expect(trackSpy).not.toHaveBeenCalled()
  })
})
