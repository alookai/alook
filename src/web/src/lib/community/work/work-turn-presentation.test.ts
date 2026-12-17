import { describe, expect, it } from "vitest"
import type { WorkToolCallBlock, WorkTurnBlock } from "@alook/shared"
import {
  extractVisibleFinalText,
  formatWorkTurnCopyText,
  groupWorkTraceBlocks,
  isSubstantiveIntermediateReply,
  partitionTurnBlocks,
} from "./work-turn-presentation"

function makeTool(
  callId: string,
  category: WorkToolCallBlock["category"],
  overrides: Partial<WorkToolCallBlock> = {},
): WorkToolCallBlock {
  return {
    kind: "tool_call",
    callId,
    name: category === "read" ? "Read" : category === "search" ? "Grep" : category === "edit" ? "Edit" : "Bash",
    category,
    status: "completed",
    ...overrides,
  }
}

describe("work-turn-presentation", () => {
  describe("groupWorkTraceBlocks", () => {
    it("groups consecutive completed read calls into unique file count or repeat count via workspace-relative dedup", () => {
      const blocks: WorkTurnBlock[] = [
        makeTool("r1", "read", { target: "/workspace/alook/src/a.ts" }),
        makeTool("r2", "read", { target: "src/b.ts:1:40" }),
        makeTool("r3", "read", { target: "/workspace/alook/src/a.ts:41-90" }),
        makeTool("e1", "edit", { target: "src/a.ts" }),
        makeTool("r4", "read", { target: "/workspace/alook/src/c.ts:1:50" }),
        makeTool("r5", "read", { target: "src/c.ts:51:100" }),
      ]
      const entries = groupWorkTraceBlocks(blocks, "/workspace/alook")
      expect(entries).toHaveLength(3)

      expect(entries[0]).toMatchObject({
        kind: "tool_group",
        category: "read",
        label: "Read 2 files",
        key: "group:read:r1",
      })
      expect(entries[0]?.kind === "tool_group" && entries[0].calls.map((c) => c.callId)).toEqual(["r1", "r2", "r3"])

      expect(entries[1]).toMatchObject({
        kind: "block",
        index: 3,
      })

      expect(entries[2]).toMatchObject({
        kind: "tool_group",
        category: "read",
        label: "Read 2 times",
        key: "group:read:r4",
      })
    })

    it("groups consecutive completed search calls and keeps single, edit, command, running, and error calls ungrouped", () => {
      const blocks: WorkTurnBlock[] = [
        makeTool("s1", "search", { target: "partitionTurnBlocks" }),
        makeTool("s2", "search", { target: "WorkTurnTraceFold" }),
        makeTool("s3", "search", { target: "followLive" }),
        makeTool("s_run", "search", { target: "still running", status: "running" }),
        makeTool("r_single", "read", { target: "src/only.ts" }),
        makeTool("r_err", "read", { target: "src/missing.ts", status: "error" }),
        makeTool("e1", "edit", { target: "src/a.ts" }),
        makeTool("e2", "edit", { target: "src/b.ts" }),
        makeTool("c1", "command", { target: "pnpm lint" }),
        makeTool("c2", "command", { target: "pnpm test" }),
      ]
      const entries = groupWorkTraceBlocks(blocks)
      expect(entries[0]).toMatchObject({
        kind: "tool_group",
        category: "search",
        label: "Searched 3 queries",
        key: "group:search:s1",
      })
      // Remaining 7 blocks stay individual ungrouped entries
      expect(entries.slice(1).every((entry) => entry.kind === "block")).toBe(true)
      expect(entries).toHaveLength(8)
    })

    it("does not group across different categories or non-tool blocks", () => {
      const blocks: WorkTurnBlock[] = [
        makeTool("r1", "read", { target: "src/a.ts" }),
        makeTool("s1", "search", { target: "foo" }),
        makeTool("r2", "read", { target: "src/b.ts" }),
        { kind: "reasoning", text: "Comparing outputs" },
        makeTool("r3", "read", { target: "src/c.ts" }),
      ]
      const entries = groupWorkTraceBlocks(blocks)
      expect(entries).toHaveLength(5)
      expect(entries.every((e) => e.kind === "block")).toBe(true)
    })
  })

  describe("partitionTurnBlocks & substantive intermediate reply retention", () => {
    it("folds short narration notes and trailing lead-ins into one merged work segment", () => {
      const blocks: WorkTurnBlock[] = [
        { kind: "reasoning", text: "Planning edits" },
        makeTool("r1", "read", { target: "src/a.ts" }),
        { kind: "text", text: "Let me check the height cache next:" },
        makeTool("r2", "read", { target: "src/b.ts" }),
        { kind: "text", text: "Checking one more file…" },
        makeTool("c1", "command", { target: "pnpm test" }),
        { kind: "text", text: "All done and tests pass." },
      ]
      const segments = partitionTurnBlocks(blocks)
      expect(segments).toHaveLength(2)
      expect(segments[0]).toMatchObject({ kind: "work", startIndex: 0 })
      expect(segments[0]?.kind === "work" && segments[0].blocks).toHaveLength(6)
      expect(segments[1]).toMatchObject({ kind: "prose", startIndex: 6 })
      expect(extractVisibleFinalText(blocks)).toBe("All done and tests pass.")
    })

    it("retains substantive intermediate replies (headings, code fences, multi-item lists, >=240 chars multi-sentence/paragraph) outside folds", () => {
      const headingReply = "## Root Cause\nThe virtualizer used stale mobile row estimates."
      const codeReply = "Patched the selector:\n```ts\nconst height = 30\n```"
      const listReply = "Two fixes applied:\n- Tightened row height to 30px\n- Synced virtualizer estimates"
      const longMultiSentence =
        "I inspected the mobile Workbench sidebar layout and traced the excessive vertical spacing to two distinct sources. "
        + "First, individual thread rows and folder headers still enforced 36px minimum height below 640px instead of matching desktop 30px density. "
        + "Second, section headers kept 32px height with an 8px top gap."

      expect(isSubstantiveIntermediateReply(headingReply)).toBe(true)
      expect(isSubstantiveIntermediateReply(codeReply)).toBe(true)
      expect(isSubstantiveIntermediateReply(listReply)).toBe(true)
      expect(isSubstantiveIntermediateReply(longMultiSentence)).toBe(true)

      expect(isSubstantiveIntermediateReply("Checking the sidebar files now.")).toBe(false)
      expect(isSubstantiveIntermediateReply("Let me inspect these files:")).toBe(false)
      expect(isSubstantiveIntermediateReply("Running the test suite…")).toBe(false)
      expect(isSubstantiveIntermediateReply("- Single bullet note only")).toBe(false)
      expect(isSubstantiveIntermediateReply("A".repeat(260) + ":")).toBe(false)

      const blocks: WorkTurnBlock[] = [
        makeTool("r1", "read", { target: "src/a.ts" }),
        { kind: "text", text: "Short narration note." },
        makeTool("e1", "edit", { target: "src/a.ts" }),
        { kind: "text", text: headingReply },
        { kind: "text", text: "Now verifying tests…" },
        makeTool("c1", "command", { target: "pnpm test" }),
        { kind: "text", text: "Final verified summary." },
      ]
      const segments = partitionTurnBlocks(blocks)
      expect(segments.map((s) => s.kind)).toEqual(["work", "prose", "work", "prose"])
      expect(segments[0]?.kind === "work" && segments[0].blocks).toHaveLength(3)
      expect(segments[1]?.kind === "prose" && segments[1].blocks.map((b) => b.text)).toEqual([headingReply])
      expect(segments[2]?.kind === "work" && segments[2].blocks).toHaveLength(2)
      expect(segments[3]?.kind === "prose" && segments[3].blocks.map((b) => b.text)).toEqual(["Final verified summary."])

      // Copy joins all retained prose segments while excluding swallowed narration notes
      expect(extractVisibleFinalText(blocks)).toBe(`${headingReply}\n\nFinal verified summary.`)
      expect(formatWorkTurnCopyText(blocks, "fallback")).toBe(`${headingReply}\n\nFinal verified summary.`)
      expect(formatWorkTurnCopyText([], "  fallback text  ")).toBe("fallback text")
    })

    it("ignores standalone NO_REPLY sentinel blocks and fallbackText across partitioning and copy text", () => {
      const blocks: WorkTurnBlock[] = [
        makeTool("e1", "edit", { target: "src/a.ts" }),
        { kind: "text", text: "NO_REPLY\n\n" },
        { kind: "text", text: "  `NO_REPLY` \r\n" },
      ]
      const segments = partitionTurnBlocks(blocks)
      expect(segments.map((s) => s.kind)).toEqual(["work"])
      expect(extractVisibleFinalText(blocks)).toBe("")
      expect(formatWorkTurnCopyText(blocks, "NO_REPLY\n\n")).toBe("")
      expect(formatWorkTurnCopyText([], "NO_REPLY\n\n")).toBe("")
      expect(formatWorkTurnCopyText([], "`NO_REPLY`\n\n")).toBe("")
    })
  })
})
