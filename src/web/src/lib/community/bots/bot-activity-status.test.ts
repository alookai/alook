import { describe, expect, it } from "vitest"
import { BOT_ACTIVITY_PRESETS, pickMaskedBotStatus, type OwnedBotRuntimeEntry } from "@alook/shared"
import {
  deriveBotRuntimeState,
  resolveScopedMemberBotState,
  runtimeSuppressesBotActivity,
} from "./bot-activity-status"

describe("resolveScopedMemberBotState", () => {
  it("projects visible bots (online, offline, and owned runtime) with offline active-preset scrubbing", () => {
    const working = resolveScopedMemberBotState({
      userId: "bot_vis",
      isScopedBot: true,
      liveProfile: { kind: "bot", presence: "online", statusEmoji: "⚡", statusText: "Working" },
    })
    expect(working).toMatchObject({
      kind: "bot",
      isHiddenBot: false,
      statusEmoji: "⚡",
      statusText: "Working",
      runtimeState: { state: "running", isWorking: true, canStop: true },
    })

    const offlineActive = resolveScopedMemberBotState({
      userId: "bot_vis",
      isScopedBot: true,
      liveProfile: { kind: "bot", presence: "offline", statusEmoji: "⚡", statusText: "Working" },
    })
    expect(offlineActive).toMatchObject({
      kind: "bot",
      isHiddenBot: false,
      statusEmoji: null,
      statusText: null,
      runtimeState: { state: "offline", isWorking: false, canStop: false },
    })

    const offlineCustom = resolveScopedMemberBotState({
      userId: "bot_vis",
      isScopedBot: true,
      liveProfile: { kind: "bot", presence: "offline", statusEmoji: "🎨", statusText: "Designing" },
    })
    expect(offlineCustom).toMatchObject({
      kind: "bot",
      isHiddenBot: false,
      statusEmoji: "🎨",
      statusText: "Designing",
      runtimeState: { state: "offline", isWorking: false, canStop: false },
    })

    const ownedWorking: OwnedBotRuntimeEntry = {
      botId: "bot_owned",
      machineId: "m_1",
      online: true,
      state: "working",
      clones: [],
    }
    const ownedResult = resolveScopedMemberBotState({
      userId: "bot_owned",
      isScopedBot: true,
      liveProfile: {
        kind: "bot",
        presence: "offline",
        statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji,
        statusText: BOT_ACTIVITY_PRESETS.idle.text,
      },
      ownedRuntime: ownedWorking,
      ownedRuntimeHydrated: true,
    })
    expect(ownedResult).toMatchObject({
      kind: "bot",
      isHiddenBot: false,
      statusEmoji: null,
      statusText: null,
      runtimeState: { state: "running", isWorking: true, canStop: true },
    })

    const hydratedMissing = resolveScopedMemberBotState({
      userId: "bot_owned",
      isScopedBot: true,
      liveProfile: { kind: "bot", presence: "online", statusEmoji: "⚡", statusText: "Working" },
      ownedRuntime: undefined,
      ownedRuntimeHydrated: true,
    })
    expect(hydratedMissing).toMatchObject({
      kind: "bot",
      isHiddenBot: false,
      statusEmoji: null,
      statusText: null,
      runtimeState: { state: "offline", isWorking: false, canStop: false },
    })
  })

  it(
    "fails closed on hidden bots (cross-server & Group DM) and never leaks global kind='bot' or active presets",
    () => {
    const expectedMask = pickMaskedBotStatus("bot_hidden_1")

    for (const isScopedBot of [false, undefined] as const) {
      // Scoped non-active masked status from server/group-dm window is preserved
      const withScopedMask = resolveScopedMemberBotState({
        userId: "bot_hidden_1",
        isScopedBot,
        liveProfile: { kind: "bot", presence: "online", statusEmoji: "⚡", statusText: "Working" },
        resourceProfile: { statusEmoji: "🔥", statusText: "Crafting" },
        scopedStatus: { statusEmoji: "☕", statusText: "Coffee break" },
      })
      expect(withScopedMask).toEqual({
        kind: "human",
        isHiddenBot: true,
        statusEmoji: "☕",
        statusText: "Coffee break",
        runtimeState: null,
      })

      // Explicit null scoped status stays null without falling back to global liveProfile
      const explicitNull = resolveScopedMemberBotState({
        userId: "bot_hidden_1",
        isScopedBot,
        liveProfile: { kind: "bot", presence: "online", statusEmoji: "🧠", statusText: "Thinking" },
        scopedStatus: { statusEmoji: null, statusText: null },
      })
      expect(explicitNull).toEqual({
        kind: "human",
        isHiddenBot: true,
        statusEmoji: null,
        statusText: null,
        runtimeState: null,
      })

      // Missing scoped status (e.g. MEMBER_JOIN / Group DM before fetch) uses deterministic mask
      const missingScoped = resolveScopedMemberBotState({
        userId: "bot_hidden_1",
        isScopedBot,
        liveProfile: { kind: "bot", presence: "online", statusEmoji: "⚡", statusText: "Working" },
        scopedStatus: {},
      })
      expect(missingScoped).toEqual({
        kind: "human",
        isHiddenBot: true,
        statusEmoji: expectedMask.statusEmoji,
        statusText: expectedMask.statusText,
        runtimeState: null,
      })

      // Even if a stale/corrupted scoped status carries an active bot preset, hidden bot scrubs to deterministic mask
      const activePresetLeak = resolveScopedMemberBotState({
        userId: "bot_hidden_1",
        isScopedBot,
        liveProfile: { kind: "bot", presence: "online", statusEmoji: "⚡", statusText: "Working" },
        scopedStatus: { statusEmoji: "⚡", statusText: "Working" },
      })
      expect(activePresetLeak).toEqual({
        kind: "human",
        isHiddenBot: true,
        statusEmoji: expectedMask.statusEmoji,
        statusText: expectedMask.statusText,
        runtimeState: null,
      })
    }
  })

  it("preserves real human preset-like custom statuses when online or offline", () => {
    for (const presence of ["online", "offline"] as const) {
      const humanWithPresetStatus = resolveScopedMemberBotState({
        userId: "u_human_1",
        isScopedBot: false,
        liveProfile: { kind: "human", presence, statusEmoji: "⚡", statusText: "Working" },
        resourceProfile: { statusEmoji: "⚡", statusText: "Working" },
        scopedStatus: { statusEmoji: "☕", statusText: "Old status" },
      })
      expect(humanWithPresetStatus).toEqual({
        kind: "human",
        isHiddenBot: false,
        statusEmoji: "⚡",
        statusText: "Working",
        runtimeState: null,
      })
    }

    const humanFallbackScoped = resolveScopedMemberBotState({
      userId: "u_human_2",
      isScopedBot: undefined,
      liveProfile: { presence: "offline" },
      resourceProfile: undefined,
      scopedStatus: { statusEmoji: "🔥", statusText: "In the zone" },
    })
    expect(humanFallbackScoped).toEqual({
      kind: "human",
      isHiddenBot: false,
      statusEmoji: "🔥",
      statusText: "In the zone",
      runtimeState: null,
    })

    const humanNoStatus = resolveScopedMemberBotState({
      userId: "u_human_3",
      isScopedBot: false,
    })
    expect(humanNoStatus).toEqual({
      kind: "human",
      isHiddenBot: false,
      statusEmoji: null,
      statusText: null,
      runtimeState: null,
    })
  })
})

describe("runtimeSuppressesBotActivity", () => {
  it("suppresses offline, hydrated-missing, and idle-without-working-clones entries only", () => {
    expect(runtimeSuppressesBotActivity(undefined, false)).toBe(false)
    expect(runtimeSuppressesBotActivity(undefined, true)).toBe(true)
    expect(runtimeSuppressesBotActivity({
      botId: "b", machineId: "m", online: false, state: "offline", clones: [],
    })).toBe(true)
    expect(runtimeSuppressesBotActivity({
      botId: "b", machineId: "m", online: true, state: "idle", clones: [],
    })).toBe(true)
    expect(runtimeSuppressesBotActivity({
      botId: "b",
      machineId: "m",
      online: true,
      state: "idle",
      clones: [{ id: "c1", purpose: "Task", status: "working", createdAt: "2026-12-28T00:00:00.000Z" }],
    })).toBe(false)
    expect(runtimeSuppressesBotActivity({
      botId: "b", machineId: "m", online: true, state: "working", clones: [],
    })).toBe(false)

    // Revoked sidechat clones suppress activity while synthetic local clones stay live.
    const revokedScopes = new Map([["ch_side_revoked", { revoked: true }]])
    expect(runtimeSuppressesBotActivity(
      {
        botId: "b",
        machineId: "m",
        online: true,
        state: "idle",
        clones: [
          {
            id: "ch_side_revoked",
            purpose: "Deleted chat",
            status: "working",
            createdAt: "2026-12-28T00:00:00.000Z",
          },
        ],
      },
      false,
      revokedScopes,
    )).toBe(true)
    expect(runtimeSuppressesBotActivity(
      {
        botId: "b",
        machineId: "m",
        online: true,
        state: "idle",
        clones: [
          {
            id: "c_0123456789abcdef",
            purpose: "Local task",
            status: "working",
            createdAt: "2026-12-28T00:00:00.000Z",
          },
        ],
      },
      false,
      revokedScopes,
    )).toBe(false)
  })

  it("derives aggregate working state from main or live working clones while keeping canStop main-only", () => {
    const cloneOnlyRuntime: OwnedBotRuntimeEntry = {
      botId: "b",
      machineId: "m",
      online: true,
      state: "idle",
      clones: [
        {
          id: "ch_side_live",
          purpose: "Task",
          status: "working",
          createdAt: "2026-12-28T00:00:00.000Z",
        },
      ],
    }

    // Clone-only working clears stale idle preset and sets isWorking=true, canStop=false.
    expect(deriveBotRuntimeState(
      {
        presence: "online",
        statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji,
        statusText: BOT_ACTIVITY_PRESETS.idle.text,
      },
      "online",
      cloneOnlyRuntime,
    )).toEqual({
      state: "running",
      isWorking: true,
      canStop: false,
      statusEmoji: null,
      statusText: null,
    })

    // Custom status survives while clone works.
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: "🎨", statusText: "Designing" },
      "online",
      cloneOnlyRuntime,
    )).toEqual({
      state: "running",
      isWorking: true,
      canStop: false,
      statusEmoji: "🎨",
      statusText: "Designing",
    })

    // Revoking the sidechat clone drops aggregate state back to idle and clears active preset.
    const revokedScopes = new Map([["ch_side_live", { revoked: true }]])
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: "⚡", statusText: "Working on it" },
      "online",
      cloneOnlyRuntime,
      true,
      revokedScopes,
    )).toEqual({
      state: "idle",
      isWorking: false,
      canStop: false,
      statusEmoji: null,
      statusText: null,
    })

    // Synthetic local clone IDs are never filtered by channelAccessScopes.
    const syntheticCloneRuntime: OwnedBotRuntimeEntry = {
      botId: "b",
      machineId: "m",
      online: true,
      state: "idle",
      clones: [
        {
          id: "c_fedcba9876543210",
          purpose: "Parallel task",
          status: "working",
          createdAt: "2026-12-28T00:00:00.000Z",
        },
      ],
    }
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: null, statusText: null },
      "online",
      syntheticCloneRuntime,
      true,
      new Map([["c_fedcba9876543210", { revoked: true }]]),
    )).toEqual({
      state: "running",
      isWorking: true,
      canStop: false,
      statusEmoji: null,
      statusText: null,
    })
  })

  it(
    "R9 B-P1-3: applyLiveBotRuntimeToProfile never overlays stale botActivityById onto kind='human' profiles",
    async () => {
    const { applyLiveBotRuntimeToProfile } = await import("./bot-activity-status")
    const humanProfile = {
      id: "bot_demoted",
      name: "Demoted",
      discriminator: "0001",
      avatar: null,
      avatarVersion: 0,
      aboutMe: "",
      bannerColor: null,
      statusEmoji: null,
      statusText: null,
      kind: "human" as const,
      ownerUserId: null,
    }
    const result = applyLiveBotRuntimeToProfile(
      humanProfile,
      "bot_demoted",
      "online",
      { statusEmoji: "⚡", statusText: "Working on it" },
    )
    expect(result).toMatchObject({
      kind: "human",
      presence: "online",
      statusEmoji: null,
      statusText: null,
    })
  })
})
