import { beforeEach, describe, expect, it } from "vitest"
import {
  applyLocalWorkTurnDone,
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  getWorkPendingTerminalTurns,
  hydrateWorkLiveTurn,
  isWorkTurnEnded,
  isWorkTurnFinalized,
  isWorkTurnLocallyTerminal,
  markWorkLiveTurnCloudSynced,
  patchWorkLiveTurnMeta,
  promoteOptimisticWorkLiveTurn,
  removeFailedLocalWorkTurns,
  resetWorkStreamStore,
  restoreFailedLocalWorkTurns,
  rollbackOptimisticWorkLiveTurn,
  startOptimisticWorkLiveTurn,
  waitForWorkTurnFinalized,
  workStreamStore,
} from "./work-stream"

function emitTextDelta(channelId: string, turnId: string, streamSeq: number, text: string, blockIndex = 0) {
  applyWorkStreamEvent({
    type: "community:work.stream",
    channelId,
    turnId,
    streamSeq,
    patch: { op: "text_delta", blockIndex, text },
  })
}

function emitReasoningDelta(channelId: string, turnId: string, streamSeq: number, text: string, blockIndex = 0) {
  applyWorkStreamEvent({
    type: "community:work.stream",
    channelId,
    turnId,
    streamSeq,
    patch: { op: "reasoning_delta", blockIndex, text },
  })
}

function hydrateSnapshot(
  channelId: string,
  turnId: string,
  streamSeq: number,
  blocks: NonNullable<Parameters<typeof hydrateWorkLiveTurn>[1]>["blocks"],
  extra: Partial<NonNullable<Parameters<typeof hydrateWorkLiveTurn>[1]>> = {},
) {
  hydrateWorkLiveTurn(channelId, {
    channelId,
    turnId,
    runtime: "codex",
    streamSeq,
    blocks,
    startedAt: "2026-12-12T08:00:00.000Z",
    ...extra,
  })
}

describe("workStreamStore (Route B)", () => {
  beforeEach(() => {
    resetWorkStreamStore()
  })

  it("accumulates contiguous text, reasoning, and normalized tool_upsert patches monotonically from seq 0", () => {
    emitReasoningDelta("ch_wt_1", "turn_1", 0, "Inspecting ")
    emitReasoningDelta("ch_wt_1", "turn_1", 1, "layout.")
    // Stale seq ignored
    emitReasoningDelta("ch_wt_1", "turn_1", 1, "DUP")
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 2,
      patch: {
        op: "tool_upsert",
        blockIndex: 1,
        block: {
          kind: "tool_call",
          callId: "c1",
          name: "Bash",
          category: "command",
          target: "pnpm test",
          status: "running",
        },
      },
    })
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 3,
      patch: {
        op: "tool_upsert",
        blockIndex: 1,
        block: {
          kind: "tool_call",
          callId: "c1",
          name: "Bash",
          category: "command",
          target: "pnpm test",
          outputPreview: "6 passed",
          status: "completed",
          durationMs: 900,
        },
      },
    })
    emitTextDelta("ch_wt_1", "turn_1", 4, "Done.", 2)

    const state = workStreamStore.state.get("ch_wt_1")
    expect(state?.streamSeq).toBe(4)
    expect(state?.needsHydration).toBe(false)
    expect(state?.blocks).toEqual([
      { kind: "reasoning", text: "Inspecting layout." },
      {
        kind: "tool_call",
        callId: "c1",
        name: "Bash",
        category: "command",
        target: "pnpm test",
        outputPreview: "6 passed",
        status: "completed",
        durationMs: 900,
      },
      { kind: "text", text: "Done." },
    ])
  })

  it("buffers mid-turn/gap deltas for /live hydration and replays post-snapshot patches without losing earlier blocks", () => {
    // Mid-turn join: streamSeq 4 arrives before /live snapshot
    emitTextDelta("ch_wt_1", "turn_1", 4, " world!", 1)
    expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(true)

    // Null hydration never wipes active state
    hydrateWorkLiveTurn("ch_wt_1", null)
    expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(true)

    // Authoritative /live snapshot at seq 3 replaces gapped baseline and replays buffered seq 4
    hydrateSnapshot("ch_wt_1", "turn_1", 3, [
      { kind: "reasoning", text: "Earlier reasoning" },
      { kind: "text", text: "Hello" },
    ])
    const hydrated = workStreamStore.state.get("ch_wt_1")
    expect(hydrated?.needsHydration).toBe(false)
    expect(hydrated?.streamSeq).toBe(4)
    expect(hydrated?.blocks).toEqual([
      { kind: "reasoning", text: "Earlier reasoning" },
      { kind: "text", text: "Hello world!" },
    ])

    // Stale REST hydration after contiguous state is ignored
    hydrateSnapshot("ch_wt_1", "turn_1", 2, [{ kind: "text", text: "Stale REST" }])
    expect(workStreamStore.state.get("ch_wt_1")?.streamSeq).toBe(4)

    clearWorkLiveTurn("ch_wt_1", "turn_1")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
  })

  it("only replays contiguous buffered patches after /live hydration and retains gapped tails", () => {
    // Buffer seq 3 and seq 5 (missing seq 4)
    emitTextDelta("ch_wt_2", "turn_gap", 3, " three")
    emitTextDelta("ch_wt_2", "turn_gap", 5, " five")

    // /live returns seq 2 -> seq 3 applies contiguously, seq 5 stays buffered with needsHydration=true
    hydrateSnapshot("ch_wt_2", "turn_gap", 2, [{ kind: "text", text: "two" }])
    const partial = workStreamStore.state.get("ch_wt_2")
    expect(partial?.streamSeq).toBe(3)
    expect(partial?.needsHydration).toBe(true)
    expect(partial?.bufferedPatches.map((p) => p.streamSeq)).toEqual([5])
    expect(partial?.blocks).toEqual([{ kind: "text", text: "two three" }])

    // An older /live snapshot (seq <= 3) must never regress the partially hydrated stream
    hydrateSnapshot("ch_wt_2", "turn_gap", 2, [{ kind: "text", text: "regressed" }])
    expect(workStreamStore.state.get("ch_wt_2")?.streamSeq).toBe(3)
    expect(workStreamStore.state.get("ch_wt_2")?.blocks).toEqual([{ kind: "text", text: "two three" }])

    // Second /live snapshot fills seq 4 -> seq 5 replays cleanly and hydration clears
    hydrateSnapshot("ch_wt_2", "turn_gap", 4, [{ kind: "text", text: "two three four" }])
    const complete = workStreamStore.state.get("ch_wt_2")
    expect(complete?.streamSeq).toBe(5)
    expect(complete?.needsHydration).toBe(false)
    expect(complete?.bufferedPatches).toEqual([])
    expect(complete?.blocks).toEqual([{ kind: "text", text: "two three four five" }])
  })

  it("merges pendingInput, sessionPhase, usage, and subagents on hydration and patchWorkLiveTurnMeta without regressing blocks", () => {
    emitTextDelta("ch_wt_meta", "turn_meta", 0, "Working on patch.")

    const pendingInput = {
      requestId: "req_meta",
      turnId: "turn_meta",
      kind: "approval" as const,
      title: "Run migration?",
      options: [{ id: "approve", label: "Approve", style: "primary" as const }],
      createdAt: "2026-12-12T08:00:05.000Z",
    }
    const usage = {
      inputTokens: 12_000,
      outputTokens: 1_500,
      contextTokens: 50_000,
      contextWindow: 200_000,
      contextPercent: 25,
    }
    const subagents = [
      { id: "sa_1", label: "Codebase Researcher", status: "running" as const, detail: "Reading routes" },
    ]

    // Hydrate at same streamSeq (0) -> blocks preserved, metadata merged
    hydrateSnapshot("ch_wt_meta", "turn_meta", 0, [{ kind: "text", text: "older snapshot text" }], {
      runtime: "claude",
      pendingInput,
      sessionPhase: "waiting_input",
      usage,
      subagents,
    })

    const afterMetaHydrate = workStreamStore.state.get("ch_wt_meta")
    expect(afterMetaHydrate?.blocks).toEqual([{ kind: "text", text: "Working on patch." }])
    expect(afterMetaHydrate?.pendingInput).toEqual(pendingInput)
    expect(afterMetaHydrate?.sessionPhase).toBe("waiting_input")
    expect(afterMetaHydrate?.usage).toEqual(usage)
    expect(afterMetaHydrate?.subagents).toEqual(subagents)

    // patchWorkLiveTurnMeta updates phase and clears pendingInput while preserving usage/subagents
    patchWorkLiveTurnMeta("ch_wt_meta", "turn_meta", {
      pendingInput: null,
      sessionPhase: "compacting",
    })
    const afterPatch = workStreamStore.state.get("ch_wt_meta")
    expect(afterPatch?.pendingInput).toBeNull()
    expect(afterPatch?.sessionPhase).toBe("compacting")
    expect(afterPatch?.usage).toEqual(usage)
    expect(afterPatch?.subagents).toEqual(subagents)

    // Mismatched turnId is ignored
    patchWorkLiveTurnMeta("ch_wt_meta", "turn_other", { sessionPhase: "cold" })
    expect(workStreamStore.state.get("ch_wt_meta")?.sessionPhase).toBe("compacting")
  })

  it("upserts a streamSeq:-1 live entry when patchWorkLiveTurnMeta arrives before work:stream and preserves meta on seq 0", () => {
    const pendingInput = {
      requestId: "req_pre_stream",
      turnId: "turn_pre",
      kind: "approval" as const,
      title: "Run tests?",
      options: [{ id: "approve", label: "Approve", style: "primary" as const }],
      createdAt: "2026-12-12T08:00:01.000Z",
    }
    const subagents = [{ id: "sa_pre", label: "Explore", status: "running" as const }]

    patchWorkLiveTurnMeta("ch_pre", "turn_pre", {
      pendingInput,
      sessionPhase: "waiting_input",
      subagents,
    })
    expect(workStreamStore.state.get("ch_pre")).toMatchObject({
      turnId: "turn_pre",
      streamSeq: -1,
      pendingInput,
      sessionPhase: "waiting_input",
      subagents,
    })

    emitTextDelta("ch_pre", "turn_pre", 0, "First token")
    expect(workStreamStore.state.get("ch_pre")).toMatchObject({
      turnId: "turn_pre",
      streamSeq: 0,
      blocks: [{ kind: "text", text: "First token" }],
      pendingInput,
      sessionPhase: "waiting_input",
      subagents,
    })
  })

  it("supports optimistic local start, O(1) dedup against late cloud frames, and terminal lock until finalized", () => {
    startOptimisticWorkLiveTurn("ch_local", "wt_local_turn_1")
    expect(workStreamStore.state.get("ch_local")).toMatchObject({
      turnId: "wt_local_turn_1",
      streamSeq: -1,
      blocks: [],
      sessionPhase: "starting",
    })

    // Local SSE seq 0 applies contiguously
    emitTextDelta("ch_local", "wt_local_turn_1", 0, "Fast local token")
    // Duplicate late cloud WS seq 0 is ignored O(1)
    emitTextDelta("ch_local", "wt_local_turn_1", 0, "DUPLICATE")
    expect(workStreamStore.state.get("ch_local")?.blocks).toEqual([{ kind: "text", text: "Fast local token" }])

    // Local work:turn_done locks terminal snapshot immediately
    applyLocalWorkTurnDone("ch_local", {
      turnId: "wt_local_turn_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Fast local token — done." }],
      finalText: "Fast local token — done.",
      usage: { inputTokens: 100, outputTokens: 20 },
    })
    expect(isWorkTurnLocallyTerminal("wt_local_turn_1")).toBe(true)
    expect(isWorkTurnEnded("wt_local_turn_1")).toBe(true)
    expect(isWorkTurnFinalized("wt_local_turn_1")).toBe(false)
    expect(workStreamStore.state.get("ch_local")?.terminal).toMatchObject({
      status: "completed",
      finalText: "Fast local token — done.",
    })

    // Late stream frames, metadata patches, or /live snapshots must not regress terminal state
    emitTextDelta("ch_local", "wt_local_turn_1", 1, " late")
    hydrateSnapshot("ch_local", "wt_local_turn_1", 5, [{ kind: "text", text: "stale snapshot" }])
    patchWorkLiveTurnMeta("ch_local", "wt_local_turn_1", { sessionPhase: "running" })
    expect(workStreamStore.state.get("ch_local")?.blocks).toEqual([{ kind: "text", text: "Fast local token — done." }])
    expect(workStreamStore.state.get("ch_local")?.terminal?.status).toBe("completed")

    // Cloud persistence clears live turn and promotes turnId to finalized
    clearWorkLiveTurn("ch_local", "wt_local_turn_1")
    expect(workStreamStore.state.get("ch_local")).toBeUndefined()
    expect(isWorkTurnFinalized("wt_local_turn_1")).toBe(true)
    expect(isWorkTurnLocallyTerminal("wt_local_turn_1")).toBe(false)
  })

  it("retains unpersisted local terminal turns when a follow-up turn starts, preserves early sessionPhase, and resolves finalization waiters", async () => {
    applyLocalWorkTurnDone("ch_chain", {
      turnId: "wt_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Turn 1 answer" }],
      finalText: "Turn 1 answer",
    })

    // Early SSE metadata arrives for wt_2 before optimistic start -> archives wt_1 and sets waiting_input
    patchWorkLiveTurnMeta("ch_chain", "wt_2", { sessionPhase: "waiting_input" })
    expect(getWorkPendingTerminalTurns("ch_chain").map((t) => t.turnId)).toEqual(["wt_1"])

    // Optimistic start must NOT downgrade waiting_input back to starting, and must set localPendingSync
    startOptimisticWorkLiveTurn("ch_chain", "wt_2", { sessionPhase: "starting", localPendingSync: true })
    expect(workStreamStore.state.get("ch_chain")).toMatchObject({
      turnId: "wt_2",
      sessionPhase: "waiting_input",
      localPendingSync: true,
    })

    markWorkLiveTurnCloudSynced("ch_chain", "wt_2")
    expect(workStreamStore.state.get("ch_chain")?.localPendingSync).toBe(false)

    const waitPromise = waitForWorkTurnFinalized("wt_1", 1000)
    clearWorkLiveTurn("ch_chain", "wt_1")
    await expect(waitPromise).resolves.toBe(true)
    expect(getWorkPendingTerminalTurns("ch_chain")).toEqual([])
    expect(workStreamStore.state.get("ch_chain")?.turnId).toBe("wt_2")
  })

  it("buffers >256 gapped patches with O(1) dedup and bounded eviction without churning subscribers while awaiting hydration", () => {
    let storeNotifications = 0
    const sub = workStreamStore.subscribe(() => {
      storeNotifications += 1
    })

    try {
      // First gapped patch (seq 1) transitions channel into needsHydration = true (1 store notification)
      emitTextDelta("ch_buf", "turn_buf", 1, "1,")
      expect(storeNotifications).toBe(1)

      // 300 additional gapped patches + duplicates must NOT re-emit store state while already needsHydration
      for (let seq = 2; seq <= 300; seq += 1) {
        emitTextDelta("ch_buf", "turn_buf", seq, `${seq},`)
      }
      // Duplicate seq 300 ignored cleanly
      emitTextDelta("ch_buf", "turn_buf", 300, "DUP,")
      expect(storeNotifications).toBe(1)

      // Bounded to newest 256 patches (45..300): hydrating at seq 44 replays 45..300 contiguously
      hydrateSnapshot("ch_buf", "turn_buf", 44, [{ kind: "text", text: "base:" }])
      const hydrated = workStreamStore.state.get("ch_buf")
      expect(hydrated?.streamSeq).toBe(300)
      expect(hydrated?.needsHydration).toBe(false)
      expect(hydrated?.bufferedPatches).toEqual([])
      const text = hydrated?.blocks[0]?.kind === "text" ? hydrated.blocks[0].text : ""
      expect(text.startsWith("base:45,46,")).toBe(true)
      expect(text.endsWith("299,300,")).toBe(true)
      expect(text).not.toContain("DUP")
    } finally {
      sub.unsubscribe()
    }
  })

  it("drains contiguous buffered patches when hydrating a seeded streamSeq=-1 snapshot during needsHydration", () => {
    emitTextDelta("ch_seed_drain", "turn_seed_1", 1, " world")
    emitTextDelta("ch_seed_drain", "turn_seed_1", 0, "Hello")
    expect(workStreamStore.state.get("ch_seed_drain")?.needsHydration).toBe(true)

    hydrateSnapshot("ch_seed_drain", "turn_seed_1", -1, [], { runtime: "claude" })

    const state = workStreamStore.state.get("ch_seed_drain")
    expect(state?.needsHydration).toBe(false)
    expect(state?.streamSeq).toBe(1)
    expect(state?.blocks).toEqual([{ kind: "text", text: "Hello world" }])
  })

  it("handles promoteOptimisticWorkLiveTurn edge paths, rollback guards, and gapped patches on optimistic reading turns", () => {
    // 1. Promoting into an already-finalized realTurnId rolls back the optimistic placeholder
    clearWorkLiveTurn("ch_opt_ended", "turn_already_done")
    startOptimisticWorkLiveTurn("ch_opt_ended", "tmp_1", {
      optimisticPending: true,
      sessionPhase: "reading",
    })
    promoteOptimisticWorkLiveTurn("ch_opt_ended", "tmp_1", "turn_already_done")
    expect(workStreamStore.state.get("ch_opt_ended")).toBeUndefined()

    // 2. Promoting on missing channel or mismatched tempTurnId is a safe no-op
    promoteOptimisticWorkLiveTurn("ch_missing", "tmp_missing", "turn_real_missing")
    expect(workStreamStore.state.get("ch_missing")).toBeUndefined()

    startOptimisticWorkLiveTurn("ch_opt_match", "turn_real_1", {
      optimisticPending: true,
      sessionPhase: "reading",
    })
    // Rollback ignores empty or mismatched tempTurnId
    rollbackOptimisticWorkLiveTurn("ch_opt_match", "")
    rollbackOptimisticWorkLiveTurn("ch_opt_match", "tmp_other")
    expect(workStreamStore.state.get("ch_opt_match")?.turnId).toBe("turn_real_1")

    // When existing.turnId already equals realTurnId, promote clears optimisticPending & advances reading -> running
    promoteOptimisticWorkLiveTurn("ch_opt_match", "tmp_old", "turn_real_1", "running")
    expect(workStreamStore.state.get("ch_opt_match")).toMatchObject({
      turnId: "turn_real_1",
      optimisticPending: undefined,
      sessionPhase: "running",
    })
    // Re-promoting an already settled entry is a no-op
    promoteOptimisticWorkLiveTurn("ch_opt_match", "tmp_old", "turn_real_1", "running")
    expect(workStreamStore.state.get("ch_opt_match")?.sessionPhase).toBe("running")

    // Mismatched tempTurnId leaves existing turn untouched
    promoteOptimisticWorkLiveTurn("ch_opt_match", "tmp_wrong", "turn_real_2", "running")
    expect(workStreamStore.state.get("ch_opt_match")?.turnId).toBe("turn_real_1")

    // 3. Gapped work:stream patch on an optimistic reading turn clears optimisticPending and advances phase to running
    startOptimisticWorkLiveTurn("ch_opt_gap", "turn_gap_opt", {
      optimisticPending: true,
      sessionPhase: "reading",
    })
    emitTextDelta("ch_opt_gap", "turn_gap_opt", 2, "late chunk")
    expect(workStreamStore.state.get("ch_opt_gap")).toMatchObject({
      turnId: "turn_gap_opt",
      needsHydration: true,
      optimisticPending: undefined,
      sessionPhase: "running",
    })
  })

  it("clears stranded optimistic Reading turn on Local-Win instant completion while preserving live Local-Win replacement", () => {
    // 1. Live Local-Win replaces opt-* -> rollbackOptimisticWorkLiveTurn(opt-*) is a safe no-op
    startOptimisticWorkLiveTurn("ch_lw_1", "opt-lw-1", {
      optimisticPending: true,
      sessionPhase: "reading",
    })
    startOptimisticWorkLiveTurn("ch_lw_1", "turn_lw_live", {
      localPendingSync: true,
      sessionPhase: "starting",
    })
    rollbackOptimisticWorkLiveTurn("ch_lw_1", "opt-lw-1")
    expect(workStreamStore.state.get("ch_lw_1")?.turnId).toBe("turn_lw_live")

    // 2. Instant Local-Win already finalized before startOptimisticWorkLiveTurn -> opt-* stays stranded until rollback cleans it
    startOptimisticWorkLiveTurn("ch_lw_2", "opt-lw-2", {
      optimisticPending: true,
      sessionPhase: "reading",
    })
    clearWorkLiveTurn("ch_lw_2", "turn_lw_instant")
    startOptimisticWorkLiveTurn("ch_lw_2", "turn_lw_instant", { localPendingSync: true })
    expect(workStreamStore.state.get("ch_lw_2")?.turnId).toBe("opt-lw-2")
    rollbackOptimisticWorkLiveTurn("ch_lw_2", "opt-lw-2")
    expect(workStreamStore.state.get("ch_lw_2")).toBeUndefined()
  })

  it("drops empty failed local turns immediately, never archives failed turns into pending terminals, and removes/restores non-empty failed live turns cleanly", () => {
    // Seed a completed terminal turn -> archived into pending terminals when a newer turn completes
    applyLocalWorkTurnDone("ch_rf_1", {
      turnId: "t_done_ok",
      status: "completed",
      blocks: [],
      finalText: "ok",
    })
    // Empty failed turn is cancelled immediately and never enters workStreamStore or pending terminals
    applyLocalWorkTurnDone("ch_rf_1", {
      turnId: "t_fail_empty",
      status: "failed",
      blocks: [{ kind: "reasoning", text: "Only thinking" }],
      finalText: "",
      error: "Empty failure",
    })
    expect(workStreamStore.state.get("ch_rf_1")?.turnId).toBe("t_done_ok")
    expect(getWorkPendingTerminalTurns("ch_rf_1")).toEqual([])

    // Non-empty failed turn replaces t_done_ok (archiving t_done_ok), and a second non-empty failed turn does NOT archive t_fail_1
    applyLocalWorkTurnDone("ch_rf_1", {
      turnId: "t_fail_1",
      status: "failed",
      blocks: [{ kind: "text", text: "Partial 1" }],
      finalText: "Partial 1",
      error: "First error",
    })
    applyLocalWorkTurnDone("ch_rf_1", {
      turnId: "t_fail_2",
      status: "failed",
      blocks: [{ kind: "text", text: "Partial 2" }],
      finalText: "Partial 2",
      error: "Second error",
    })

    expect(workStreamStore.state.get("ch_rf_1")?.turnId).toBe("t_fail_2")
    expect(getWorkPendingTerminalTurns("ch_rf_1").map((t) => t.turnId)).toEqual(["t_done_ok"])

    const removed = removeFailedLocalWorkTurns("ch_rf_1")
    expect(removed.liveTurn?.turnId).toBe("t_fail_2")
    expect(workStreamStore.state.get("ch_rf_1")).toBeUndefined()
    expect(getWorkPendingTerminalTurns("ch_rf_1").map((t) => t.turnId)).toEqual(["t_done_ok"])

    // Restore brings back the failed live turn without duplicating t_done_ok
    restoreFailedLocalWorkTurns("ch_rf_1", removed)
    expect(workStreamStore.state.get("ch_rf_1")?.turnId).toBe("t_fail_2")
    expect(getWorkPendingTerminalTurns("ch_rf_1").map((t) => t.turnId)).toEqual(["t_done_ok"])

    // Restore does NOT overwrite an active turn and skips finalized turns
    const removed2 = removeFailedLocalWorkTurns("ch_rf_1")
    clearWorkLiveTurn("ch_rf_1", "t_fail_2")
    startOptimisticWorkLiveTurn("ch_rf_1", "t_active_new")
    restoreFailedLocalWorkTurns("ch_rf_1", removed2)
    expect(workStreamStore.state.get("ch_rf_1")?.turnId).toBe("t_active_new")
    expect(getWorkPendingTerminalTurns("ch_rf_1").map((t) => t.turnId)).toEqual(["t_done_ok"])
  })

  it("reports desktop onboarding setup_reply once from applyLocalWorkTurnDone including empty failed turns", async () => {
    const onboarding = await import("@/lib/community/desktop-onboarding")
    const analytics = await import("@/lib/analytics-foundation")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
    try {
      onboarding.registerDesktopOnboardingSetupTurn("ch_onb_ok", "claude")
      onboarding.bindDesktopOnboardingSetupTurnId("ch_onb_ok", "t_onb_1")
      applyLocalWorkTurnDone("ch_onb_ok", {
        turnId: "t_onb_1",
        status: "completed",
        blocks: [{ kind: "text", text: "Hello!" }],
        finalText: "Hello!",
        durationMs: 800,
      })
      expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "lifecycle",
        name: "desktop.onboarding",
        surface: "setup_reply",
        target: "claude",
        outcome: "ok",
        durationMs: 800,
      }))

      // Empty hidden failed turn still records setup_reply error
      onboarding.registerDesktopOnboardingSetupTurn("ch_onb_fail", "codex")
      applyLocalWorkTurnDone("ch_onb_fail", {
        turnId: "t_onb_fail",
        status: "failed",
        blocks: [],
        finalText: "",
        error: "boom",
      })
      expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        surface: "setup_reply",
        target: "codex",
        outcome: "error",
        errorCode: "turn_failed",
      }))
    } finally {
      onboarding.clearDesktopOnboardingSetupTurns()
      trackSpy.mockRestore()
    }
  })

  it("tracks work.turn TTFT and terminal outcomes once per turn across local_bridge and cloud_ws with bounded eviction", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const streamMod = await import("./work-stream")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
    try {
      // Local bridge turn: optimistic start -> TTFT once -> completed once (cloud duplicate ignored)
      startOptimisticWorkLiveTurn("ch_tel_1", "turn_local_1", { sessionPhase: "starting", localPendingSync: true })
      streamMod.beginWorkTurnTelemetry("turn_local_1", "cloud_ws")
      streamMod.recordWorkTurnTtft("turn_local_1", "local_bridge")
      streamMod.recordWorkTurnTtft("turn_local_1", "cloud_ws")
      applyLocalWorkTurnDone("ch_tel_1", {
        turnId: "turn_local_1",
        status: "completed",
        blocks: [{ kind: "text", text: "done" }],
        finalText: "done",
      })
      streamMod.finishWorkTurnTelemetry("turn_local_1", "completed", "cloud_ws")

      // Cloud WS turn: interrupted -> cancelled/interrupted
      streamMod.beginWorkTurnTelemetry("turn_cloud_int", "cloud_ws")
      streamMod.recordWorkTurnTtft("turn_cloud_int", "cloud_ws")
      streamMod.finishWorkTurnTelemetry("turn_cloud_int", "interrupted", "cloud_ws")

      // Cloud WS turn: failed -> error/turn_failed
      streamMod.beginWorkTurnTelemetry("turn_cloud_fail", "cloud_ws")
      streamMod.finishWorkTurnTelemetry("turn_cloud_fail", "failed")

      // Unknown turn is no-op; bounded eviction drops oldest (>32)
      streamMod.recordWorkTurnTtft("turn_unknown", "cloud_ws")
      streamMod.finishWorkTurnTelemetry("turn_unknown", "completed", "cloud_ws")
      for (let i = 0; i < 35; i += 1) {
        streamMod.beginWorkTurnTelemetry(`turn_cap_${i}`, "cloud_ws")
      }
      streamMod.finishWorkTurnTelemetry("turn_cap_0", "completed", "cloud_ws")
      streamMod.finishWorkTurnTelemetry("turn_cap_34", "completed", "cloud_ws")

      const workTurnCalls = trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "work.turn")
      expect(workTurnCalls.map((e) => [e.surface, e.target, e.outcome, e.errorCode ?? ""])).toEqual([
        ["local_bridge", "ttft", "ok", ""],
        ["local_bridge", "complete", "ok", ""],
        ["cloud_ws", "ttft", "ok", ""],
        ["cloud_ws", "complete", "cancelled", "interrupted"],
        ["cloud_ws", "complete", "error", "turn_failed"],
        ["cloud_ws", "complete", "ok", ""],
      ])
    } finally {
      trackSpy.mockRestore()
    }
  })
})
