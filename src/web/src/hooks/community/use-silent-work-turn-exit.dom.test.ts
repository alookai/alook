import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import type { WorkTurnBlock } from "@alook/shared"
import { useSilentWorkTurnExit } from "./use-silent-work-turn-exit"

const EMPTY_BLOCKS: readonly WorkTurnBlock[] = []
const THINKING_BLOCKS: readonly WorkTurnBlock[] = [
  { kind: "thinking", text: "checking files" },
]

describe("useSilentWorkTurnExit", () => {
  it("preserves a real silent turn for 230ms without extra streaming renders and clears immediately if persisted", () => {
    vi.useFakeTimers()
    try {
      let renders = 0
      const observedDuringExit: Array<string | null> = []
      let captureExitFrames = false
      const persisted = new Set<string>()
      const { result, rerender } = renderHook(
        (props: Parameters<typeof useSilentWorkTurnExit>[0]) => {
          renders += 1
          const snap = useSilentWorkTurnExit(props)
          if (captureExitFrames) observedDuringExit.push(snap?.turnId ?? null)
          return snap
        },
        {
          initialProps: {
            channelId: "wt_1",
            showActive: true,
            turnId: "turn_1",
            blocks: EMPTY_BLOCKS,
            startedAtMs: 1000,
            skipSnapshot: false,
            persistedTurnIds: persisted,
          },
        },
      )

      expect(result.current).toBeNull()
      const baselineRenders = renders

      // Streaming token updates do not cause render-phase double-renders.
      rerender({
        channelId: "wt_1",
        showActive: true,
        turnId: "turn_1",
        blocks: THINKING_BLOCKS,
        startedAtMs: 1000,
        skipSnapshot: false,
        persistedTurnIds: persisted,
      })
      expect(result.current).toBeNull()
      expect(renders).toBe(baselineRenders + 1)

      // Silent completion holds the snapshot from the very first render frame
      // (zero null unmount gap before useEffect commits) for the 230ms exit transition.
      captureExitFrames = true
      rerender({
        channelId: "wt_1",
        showActive: false,
        turnId: null,
        blocks: EMPTY_BLOCKS,
        startedAtMs: 1000,
        skipSnapshot: false,
        persistedTurnIds: persisted,
      })
      captureExitFrames = false
      expect(observedDuringExit.length).toBeGreaterThanOrEqual(1)
      expect(observedDuringExit.every((id) => id === "turn_1")).toBe(true)
      expect(result.current).toMatchObject({
        channelId: "wt_1",
        turnId: "turn_1",
        blocks: THINKING_BLOCKS,
      })

      // If the persisted message arrives mid-exit, the ghost disappears immediately.
      rerender({
        channelId: "wt_1",
        showActive: false,
        turnId: null,
        blocks: EMPTY_BLOCKS,
        startedAtMs: 1000,
        skipSnapshot: false,
        persistedTurnIds: new Set(["turn_1"]),
      })
      expect(result.current).toBeNull()

      // When no real turnId exists, no synthetic ghost is captured.
      rerender({
        channelId: "wt_1",
        showActive: true,
        turnId: null,
        blocks: THINKING_BLOCKS,
        startedAtMs: 2000,
        skipSnapshot: false,
        persistedTurnIds: new Set(),
      })
      rerender({
        channelId: "wt_1",
        showActive: false,
        turnId: null,
        blocks: EMPTY_BLOCKS,
        startedAtMs: 2000,
        skipSnapshot: false,
        persistedTurnIds: new Set(),
      })
      expect(result.current).toBeNull()

      // Normal 230ms silent exit expires automatically.
      rerender({
        channelId: "wt_1",
        showActive: true,
        turnId: "turn_2",
        blocks: THINKING_BLOCKS,
        startedAtMs: 3000,
        skipSnapshot: false,
        persistedTurnIds: new Set(),
      })
      rerender({
        channelId: "wt_1",
        showActive: false,
        turnId: null,
        blocks: EMPTY_BLOCKS,
        startedAtMs: 3000,
        skipSnapshot: false,
        persistedTurnIds: new Set(),
      })
      expect(result.current?.turnId).toBe("turn_2")
      act(() => {
        vi.advanceTimersByTime(230)
      })
      expect(result.current).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
