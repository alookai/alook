import { beforeEach, describe, expect, it } from "vitest"
import {
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  hydrateWorkLiveTurn,
  patchWorkLiveTurnMeta,
  resetWorkStreamStore,
  workStreamStore,
} from "./work-stream"

describe("workStreamStore (Route B)", () => {
  beforeEach(() => {
    resetWorkStreamStore()
  })

  it("accumulates contiguous text, reasoning, and normalized tool_upsert patches monotonically from seq 0", () => {
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 0,
      patch: { op: "reasoning_delta", blockIndex: 0, text: "Inspecting " },
    })
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 1,
      patch: { op: "reasoning_delta", blockIndex: 0, text: "layout." },
    })
    // Stale seq ignored
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 1,
      patch: { op: "reasoning_delta", blockIndex: 0, text: "DUP" },
    })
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
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 4,
      patch: { op: "text_delta", blockIndex: 2, text: "Done." },
    })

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
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 4,
      patch: { op: "text_delta", blockIndex: 1, text: " world!" },
    })
    expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(true)

    // Null hydration never wipes active state
    hydrateWorkLiveTurn("ch_wt_1", null)
    expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(true)

    // Authoritative /live snapshot at seq 3 replaces gapped baseline and replays buffered seq 4
    hydrateWorkLiveTurn("ch_wt_1", {
      channelId: "ch_wt_1",
      turnId: "turn_1",
      runtime: "codex",
      streamSeq: 3,
      blocks: [
        { kind: "reasoning", text: "Earlier reasoning" },
        { kind: "text", text: "Hello" },
      ],
      startedAt: "2026-12-12T08:00:00.000Z",
    })
    const hydrated = workStreamStore.state.get("ch_wt_1")
    expect(hydrated?.needsHydration).toBe(false)
    expect(hydrated?.streamSeq).toBe(4)
    expect(hydrated?.blocks).toEqual([
      { kind: "reasoning", text: "Earlier reasoning" },
      { kind: "text", text: "Hello world!" },
    ])

    // Stale REST hydration after contiguous state is ignored
    hydrateWorkLiveTurn("ch_wt_1", {
      channelId: "ch_wt_1",
      turnId: "turn_1",
      runtime: "codex",
      streamSeq: 2,
      blocks: [{ kind: "text", text: "Stale REST" }],
      startedAt: "2026-12-12T08:00:00.000Z",
    })
    expect(workStreamStore.state.get("ch_wt_1")?.streamSeq).toBe(4)

    clearWorkLiveTurn("ch_wt_1", "turn_1")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
  })

  it("only replays contiguous buffered patches after /live hydration and retains gapped tails", () => {
    // Buffer seq 3 and seq 5 (missing seq 4)
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_2",
      turnId: "turn_gap",
      streamSeq: 3,
      patch: { op: "text_delta", blockIndex: 0, text: " three" },
    })
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_2",
      turnId: "turn_gap",
      streamSeq: 5,
      patch: { op: "text_delta", blockIndex: 0, text: " five" },
    })

    // /live returns seq 2 -> seq 3 applies contiguously, seq 5 stays buffered with needsHydration=true
    hydrateWorkLiveTurn("ch_wt_2", {
      channelId: "ch_wt_2",
      turnId: "turn_gap",
      runtime: "codex",
      streamSeq: 2,
      blocks: [{ kind: "text", text: "two" }],
      startedAt: "2026-12-12T08:00:00.000Z",
    })
    const partial = workStreamStore.state.get("ch_wt_2")
    expect(partial?.streamSeq).toBe(3)
    expect(partial?.needsHydration).toBe(true)
    expect(partial?.bufferedPatches.map((p) => p.streamSeq)).toEqual([5])
    expect(partial?.blocks).toEqual([{ kind: "text", text: "two three" }])

    // An older /live snapshot (seq <= 3) must never regress the partially hydrated stream
    hydrateWorkLiveTurn("ch_wt_2", {
      channelId: "ch_wt_2",
      turnId: "turn_gap",
      runtime: "codex",
      streamSeq: 2,
      blocks: [{ kind: "text", text: "regressed" }],
      startedAt: "2026-12-12T08:00:00.000Z",
    })
    expect(workStreamStore.state.get("ch_wt_2")?.streamSeq).toBe(3)
    expect(workStreamStore.state.get("ch_wt_2")?.blocks).toEqual([{ kind: "text", text: "two three" }])

    // Second /live snapshot fills seq 4 -> seq 5 replays cleanly and hydration clears
    hydrateWorkLiveTurn("ch_wt_2", {
      channelId: "ch_wt_2",
      turnId: "turn_gap",
      runtime: "codex",
      streamSeq: 4,
      blocks: [{ kind: "text", text: "two three four" }],
      startedAt: "2026-12-12T08:00:00.000Z",
    })
    const complete = workStreamStore.state.get("ch_wt_2")
    expect(complete?.streamSeq).toBe(5)
    expect(complete?.needsHydration).toBe(false)
    expect(complete?.bufferedPatches).toEqual([])
    expect(complete?.blocks).toEqual([{ kind: "text", text: "two three four five" }])
  })

  it("merges pendingInput, sessionPhase, usage, and subagents on hydration and patchWorkLiveTurnMeta without regressing blocks", () => {
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_meta",
      turnId: "turn_meta",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Working on patch." },
    })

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
    hydrateWorkLiveTurn("ch_wt_meta", {
      channelId: "ch_wt_meta",
      turnId: "turn_meta",
      runtime: "claude",
      streamSeq: 0,
      blocks: [{ kind: "text", text: "older snapshot text" }],
      startedAt: "2026-12-12T08:00:00.000Z",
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

    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_pre",
      turnId: "turn_pre",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "First token" },
    })
    expect(workStreamStore.state.get("ch_pre")).toMatchObject({
      turnId: "turn_pre",
      streamSeq: 0,
      blocks: [{ kind: "text", text: "First token" }],
      pendingInput,
      sessionPhase: "waiting_input",
      subagents,
    })
  })
})
