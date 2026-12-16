import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import { formatLiveToolStatus } from "@/lib/community/work/work-turn-presentation"
import { workStreamStore } from "@/stores/community/work-stream"
import { WorkLiveTurnRow } from "./work-thread-view-sections"
import { WorkTurnBlocks } from "./work-turn-blocks"
import { WorkTurnRetryContext } from "./work-turn-retry-context"

vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: ({
    text,
    streaming,
    attachments,
    authorId,
    piiSpans,
    onOpenProfile,
    perspective,
  }: {
    text: string
    streaming?: boolean
    attachments?: Array<{ id?: string }>
    authorId?: string
    piiSpans?: unknown[]
    onOpenProfile?: (userId: string) => void
    perspective?: string
  }) => (
    <div
      data-testid="mock-message-body"
      data-streaming={streaming ? "true" : "false"}
      data-attachment-ids={(attachments ?? []).map((a) => a.id ?? "").filter(Boolean).join(",")}
      data-author-id={authorId ?? ""}
      data-pii-count={String(piiSpans?.length ?? 0)}
      data-has-open-profile={onOpenProfile ? "true" : "false"}
      data-perspective={perspective ?? ""}
      onClick={() => onOpenProfile?.("u_mentioned")}
    >
      {text}
    </div>
  ),
}))

describe("WorkTurnBlocks (Route B compact tool hierarchy)", () => {
  it("shows final reply prominently with unclamped data-work-prose wrapper while folding trace into Worked for Xs", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_1"
        status="completed"
        durationMs={4200}
        blocks={[
          { kind: "reasoning", text: "Checking scroll bounds before editing." },
          { kind: "tool_call", callId: "c1", name: "Read", category: "read", target: "src/a.ts", status: "completed", durationMs: 38 },
          {
            kind: "tool_call",
            callId: "c2",
            name: "Edit",
            category: "edit",
            target: "src/b.ts",
            diff: { added: 2, removed: 1, preview: "-old\n+new" },
            status: "completed",
            durationMs: 112,
          },
          {
            kind: "tool_call",
            callId: "c3",
            name: "Bash",
            category: "command",
            target: "pnpm test",
            outputPreview: "12 passed",
            status: "completed",
            durationMs: 1400,
          },
          { kind: "text", text: "Fixed the offset and verified all tests pass." },
        ]}
      />,
    )

    // Final reply is visible immediately without clicking, wrapped in scoped [data-work-prose] (NOT outer max-w-[72ch])
    expect(view.getByText("Fixed the offset and verified all tests pass.")).toBeInTheDocument()
    const proseWrapper = view.getByTestId("mock-message-body").parentElement!
    expect(proseWrapper).toHaveAttribute("data-work-prose", "")
    expect(proseWrapper.classList.contains("min-w-0")).toBe(true)
    expect(proseWrapper.classList.contains("max-w-[72ch]")).toBe(false)

    // Reasoning and tool calls collapse into one compact "Worked for Xs" toggle with trailing chevron
    const foldToggle = view.getByTestId("work-turn-fold-toggle")
    expect(foldToggle).toHaveTextContent("Worked for 4s")
    expect(foldToggle).toHaveAttribute("aria-expanded", "false")
    expect(foldToggle.lastElementChild?.tagName.toLowerCase()).toBe("svg")
    expect(foldToggle.classList.contains("min-h-7")).toBe(true)
    expect(foldToggle.classList.contains("py-0.5")).toBe(true)
    expect(foldToggle.classList.contains("sm:h-5")).toBe(true)
    expect(foldToggle.classList.contains("max-w-full")).toBe(true)
    expect(foldToggle.classList.contains("-mx-1")).toBe(true)
    expect(view.queryByText("Checking scroll bounds before editing.")).toBeNull()
    expect(view.queryByText("+new")).toBeNull()
    expect(view.queryByText("12 passed")).toBeNull()

    // Expanding the trace reveals reasoning and non-expandable 1-line tool rows (short target only, zero diff/output drawers)
    fireEvent.click(foldToggle)
    expect(foldToggle).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText("Checking scroll bounds before editing.")).toBeInTheDocument()
    const nestedRow = view.getByTestId("work-tool-call-c2").firstElementChild as HTMLElement
    expect(view.getByTestId("work-tool-call-c2")).toHaveTextContent("Edited")
    expect(view.getByTestId("work-tool-call-c2")).toHaveTextContent("src/b.ts")
    expect(view.getByTestId("work-tool-call-c2").querySelector("button")).toBeNull()
    expect(nestedRow.classList.contains("min-h-7")).toBe(true)
    expect(nestedRow.classList.contains("sm:h-5")).toBe(true)
    expect(nestedRow.classList.contains("-mx-1")).toBe(true)
    expect(view.queryByText("+new")).toBeNull()
    expect(view.queryByText("12 passed")).toBeNull()
  })

  it("aligns top-level single tool call and Stopped indicator flush on the same left column", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_stopped"
        status="interrupted"
        blocks={[
          { kind: "tool_call", callId: "c_cmd", name: "Bash", category: "command", target: "sleep 20", status: "error" },
        ]}
      />,
    )
    const cmdRow = view.getByTestId("work-tool-call-c_cmd").firstElementChild as HTMLElement
    expect(cmdRow.classList.contains("min-h-7")).toBe(true)
    expect(cmdRow.classList.contains("sm:h-5")).toBe(true)
    expect(cmdRow.classList.contains("max-w-full")).toBe(true)
    expect(cmdRow.classList.contains("-mx-1")).toBe(true)
    expect(cmdRow.classList.contains("px-1")).toBe(true)
    expect(cmdRow.classList.contains("w-full")).toBe(false)
    expect(view.getByText("Stopped")).toBeInTheDocument()
    const stoppedRow = view.container.querySelector('[data-slot="work-turn-interrupted"]')!
    expect(stoppedRow.classList.contains("min-h-7")).toBe(true)
    expect(stoppedRow.classList.contains("sm:h-5")).toBe(true)
  })

  it("renders live trace ticker when reasoning/tool blocks stream and renders top streaming row when blocks are empty", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_stream"
        streaming
        phaseLabel="Working"
        status="failed"
        error="Connection reset before streaming completed"
        blocks={[{ kind: "reasoning", text: "Checking mobile layout bounds." }]}
      />,
    )
    // Trailing streaming reasoning renders inside work-turn-fold live ticker -> suppress duplicate top work-turn-streaming row
    expect(view.container.querySelector('[data-slot="work-turn-streaming"]')).toBeNull()
    const liveTicker = view.container.querySelector('[data-slot="work-live-ticker"]')!
    expect(liveTicker).toBeTruthy()
    expect(liveTicker).toHaveTextContent("Checking mobile layout bounds…")
    const failedRow = view.container.querySelector('[data-slot="work-turn-failed"]')!
    expect(failedRow.classList.contains("min-w-0")).toBe(true)
    expect(failedRow).toHaveTextContent("Connection reset before streaming completed")

    // When blocks is empty, top work-turn-streaming row renders
    view.rerender(
      <WorkTurnBlocks
        messageId="m_stream"
        streaming
        phaseLabel="Starting…"
        blocks={[]}
      />,
    )
    const streamingRow = view.container.querySelector('[data-slot="work-turn-streaming"]')!
    expect(streamingRow).toBeTruthy()
    expect(streamingRow).toHaveTextContent("Starting…")
    expect(streamingRow.classList.contains("min-h-7")).toBe(true)
    expect(streamingRow.classList.contains("sm:h-5")).toBe(true)
  })

  it("never prepends work-turn-streaming above existing blocks across reasoning, tools, text_delta, and settled transitions", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_cls_guard"
        streaming
        blocks={[]}
      />,
    )
    expect(view.container.querySelector('[data-slot="work-turn-streaming"]')).toBeTruthy()

    const reasoning = { kind: "reasoning" as const, text: "Inspecting streaming layout stability." }
    const runningTool1 = { kind: "tool_call" as const, callId: "t1", name: "Read", category: "read" as const, target: "a.ts", status: "running" as const }
    const runningTool2 = { kind: "tool_call" as const, callId: "t2", name: "Bash", category: "command" as const, target: "pnpm test", status: "running" as const }
    const doneTool1 = { ...runningTool1, status: "completed" as const, durationMs: 25 }
    const doneTool2 = { ...runningTool2, status: "completed" as const, durationMs: 40 }
    const prose = { kind: "text" as const, text: "Streaming answer prose." }

    const phases: Array<{ streaming: boolean; blocks: Parameters<typeof WorkTurnBlocks>[0]["blocks"] }> = [
      { streaming: true, blocks: [reasoning] },
      { streaming: true, blocks: [reasoning, runningTool1, runningTool2] },
      { streaming: true, blocks: [reasoning, doneTool1, doneTool2] },
      { streaming: true, blocks: [reasoning, doneTool1, doneTool2, prose] },
      { streaming: false, blocks: [reasoning, doneTool1, doneTool2, prose] },
    ]

    for (const phase of phases) {
      view.rerender(
        <WorkTurnBlocks
          messageId="m_cls_guard"
          streaming={phase.streaming}
          blocks={phase.blocks}
        />,
      )
      expect(view.container.querySelector('[data-slot="work-turn-streaming"]')).toBeNull()
      const root = view.container.firstElementChild!
      expect(root.firstElementChild).toHaveAttribute("data-slot", "work-turn-fold")
    }
  })

  it("renders Thought for Xs when only reasoning blocks exist and expands full reasoning inside max-h-72 ScrollArea", () => {
    const longThought = "Inspecting work-thread layout geometry across every mobile breakpoint. ".repeat(6)
    const view = render(
      <WorkTurnBlocks
        messageId="m_reason"
        status="completed"
        durationMs={3200}
        blocks={[{ kind: "reasoning", text: longThought }]}
      />,
    )

    const foldToggle = view.getByTestId("work-turn-fold-toggle")
    expect(foldToggle).toHaveTextContent("Thought for 3s")
    expect(foldToggle).toHaveAttribute("aria-expanded", "false")
    expect(foldToggle.querySelector("svg.lucide-sparkles")).toBeNull()
    expect(view.container.querySelector('[data-slot="work-reasoning"]')).toBeNull()

    fireEvent.click(foldToggle)
    expect(foldToggle).toHaveAttribute("aria-expanded", "true")
    const reasoningBlock = view.container.querySelector('[data-slot="work-reasoning"]')!
    expect(reasoningBlock).toBeTruthy()
    expect(reasoningBlock.querySelector("[data-work-prose]")).toBeTruthy()
    const scrollViewport = view.container.querySelector('[data-slot="scroll-area-viewport"]')!
    expect(scrollViewport.className).toContain("max-h-72")

    // Collapsing hides the expanded grid via data-open="false" and inert
    fireEvent.click(foldToggle)
    expect(foldToggle).toHaveAttribute("aria-expanded", "false")
    expect(view.container.querySelector(".alook-work-expand-grid")).toHaveAttribute("data-open", "false")
  })

  it("folds intermediate notes, surfaces failed tool calls outside collapsed fold, keeps tool rows non-expandable without diff previews, and streams final reply tail", () => {
    const diffPreview = "-const a = 1\n+const a = 2\n+const b = 3"
    const splitSpy = vi.spyOn(String.prototype, "split")
    try {
      const view = render(
        <WorkTurnBlocks
          messageId="m_rich"
          streaming
          status="failed"
          blocks={[
            { kind: "text", text: "Earlier intermediate note." },
            {
              kind: "tool_call",
              callId: "c_edit",
              name: "Edit",
              category: "edit",
              target: "src/a.ts",
              diff: { added: 2, removed: 1, preview: diffPreview },
              status: "completed",
            },
            {
              kind: "tool_call",
              callId: "c_run",
              name: "Bash",
              category: "command",
              target: "pnpm test",
              status: "running",
            },
            {
              kind: "tool_call",
              callId: "c_err",
              name: "Bash",
              category: "command",
              target: "pnpm lint",
              status: "error",
            },
            { kind: "text", text: "Actively streaming tail." },
          ]}
        />,
      )

      // Only the final reply tail renders outside the fold (intermediate note stays folded); tail gets streaming=true
      const bodies = view.getAllByTestId("mock-message-body")
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toHaveTextContent("Actively streaming tail.")
      expect(bodies[0]).toHaveAttribute("data-streaming", "true")

      // Running tool call drives live shimmer ticker; failed tool call surfaces visibly outside collapsed fold
      expect(view.container.querySelector('[data-slot="work-live-ticker"]')).toHaveTextContent("Running pnpm test")
      expect(view.container.querySelector('[data-slot="work-failed-tools"]')).toBeTruthy()
      expect(view.getByTestId("work-tool-call-c_err")).toHaveTextContent("Failed")
      // Default failed banner message when error prop is omitted
      expect(view.container.querySelector('[data-slot="work-turn-failed"]')).toHaveTextContent("Turn failed")

      // Diff preview was NOT split while fold & row are collapsed
      const callsBeforeOpen = splitSpy.mock.instances.filter((v) => v === diffPreview).length
      expect(callsBeforeOpen).toBe(0)

      // Expanding fold reveals intermediate note + running/edit tool rows, while tool rows stay compact and never expand or split diffs
      fireEvent.click(view.getByTestId("work-turn-fold-toggle"))
      expect(view.container.querySelector('[data-slot="work-intermediate-note"]')).toHaveTextContent("Earlier intermediate note.")
      expect(view.getByTestId("work-tool-call-c_run")).toHaveTextContent("Running")
      expect(view.getByTestId("work-tool-call-c_edit")).toHaveTextContent("src/a.ts")
      expect(view.getByTestId("work-tool-call-c_edit").querySelector("button")).toBeNull()
      expect(view.queryByText("+const b = 3")).toBeNull()
      const callsAfterFoldExpand = splitSpy.mock.instances.filter((v) => v === diffPreview).length
      expect(callsAfterFoldExpand).toBe(0)
    } finally {
      splitSpy.mockRestore()
    }
  })

  it("renders Retry button only for retryable failed turns via WorkTurnRetryContext and respects offline disable", () => {
    const onRetry = vi.fn()
    const view = render(
      <WorkTurnRetryContext.Provider value={{ retryableMessageId: "m_last", disabled: false, onRetry }}>
        <WorkTurnBlocks messageId="m_old" blocks={[]} status="failed" error="Old failure" />
        <WorkTurnBlocks messageId="m_last" blocks={[]} status="failed" error="Latest failure" />
      </WorkTurnRetryContext.Provider>,
    )
    const retryButtons = view.getAllByTestId("work-turn-retry-button")
    expect(retryButtons).toHaveLength(1)
    expect(retryButtons[0]!.classList.contains("min-h-8")).toBe(true)
    fireEvent.click(retryButtons[0]!)
    expect(onRetry).toHaveBeenCalledTimes(1)

    view.rerender(
      <WorkTurnRetryContext.Provider value={{ retryableMessageId: "m_last", disabled: true, disabledReason: "Machine offline", onRetry }}>
        <WorkTurnBlocks messageId="m_last" blocks={[]} status="failed" error="Latest failure" />
      </WorkTurnRetryContext.Provider>,
    )
    expect(view.getByTestId("work-turn-retry-button")).toBeDisabled()
  })

  it("animates WorkTurnBlocks reveals only on user toggle open (never on initial Thought mount) and leaks zero WAAPI listeners", () => {
    const cancel = vi.fn()
    const listeners = new Map<string, Set<() => void>>()
    const animate = vi.fn<HTMLElement["animate"]>(() => ({
      cancel,
      addEventListener: vi.fn((type: string, cb: () => void) => {
        const set = listeners.get(type) ?? new Set<() => void>()
        set.add(cb)
        listeners.set(type, set)
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        listeners.get(type)?.delete(cb)
      }),
    }) as unknown as Animation)
    const originalAnimate = HTMLElement.prototype.animate
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList))
    HTMLElement.prototype.animate = animate
    try {
      const view = render(
        <WorkTurnBlocks
          messageId="m_motion"
          status="completed"
          blocks={[
            { kind: "reasoning", text: "Initial open thought should never animate on mount." },
            { kind: "tool_call", callId: "cm1", name: "Read", category: "read", target: "a.ts", status: "completed" },
            {
              kind: "tool_call",
              callId: "cm2",
              name: "Edit",
              category: "edit",
              target: "b.ts",
              diff: { added: 1, removed: 0, preview: "+line" },
              status: "completed",
            },
          ]}
        />,
      )

      // Collapsed trace fold must NOT animate on initial mount / virtualizer scroll-in
      expect(animate).not.toHaveBeenCalled()

      // Expanding Worked trace fold triggers 180ms continuity WAAPI reveal; collapsing does not
      const foldToggle = view.getByTestId("work-turn-fold-toggle")
      fireEvent.click(foldToggle)
      expect(animate).toHaveBeenCalledTimes(1)
      expect(animate.mock.calls[0]?.[1]).toEqual({
        duration: 180,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      })

      // ToolCallRow is non-expandable (single-line audit display only)
      expect(view.getByTestId("work-tool-call-cm2").querySelector("button")).toBeNull()

      // Collapsing does not trigger a new open animation
      fireEvent.click(foldToggle)
      expect(animate).toHaveBeenCalledTimes(1)

      // Unmount cancels and detaches every paired finish/cancel listener
      view.unmount()
      expect(listeners.get("finish")?.size ?? 0).toBe(0)
      expect(listeners.get("cancel")?.size ?? 0).toBe(0)
    } finally {
      matchMediaSpy.mockRestore()
      HTMLElement.prototype.animate = originalAnimate
    }
  })

  it("groups consecutive completed read and search tools inside expanded trace fold while keeping single/edit/running/error rows ungrouped", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_grouped"
        status="completed"
        workspaceCwd="/workspace/alook"
        blocks={[
          { kind: "tool_call", callId: "r1", name: "Read", category: "read", target: "/workspace/alook/src/a.ts", status: "completed" },
          { kind: "tool_call", callId: "r2", name: "Read", category: "read", target: "src/b.ts:1:30", status: "completed" },
          { kind: "tool_call", callId: "r3", name: "Read", category: "read", target: "src/a.ts:31:60", status: "completed" },
          { kind: "tool_call", callId: "s1", name: "Grep", category: "search", target: "partitionTurnBlocks", status: "completed" },
          { kind: "tool_call", callId: "s2", name: "Grep", category: "search", target: "WorkTurnTraceFold", status: "completed" },
          { kind: "tool_call", callId: "e1", name: "Edit", category: "edit", target: "src/a.ts", diff: { added: 1, removed: 0, preview: "+x" }, status: "completed" },
          { kind: "tool_call", callId: "r_solo", name: "Read", category: "read", target: "src/solo.ts", status: "completed" },
          { kind: "text", text: "Done." },
        ]}
      />,
    )

    fireEvent.click(view.getByTestId("work-turn-fold-toggle"))

    const readGroup = view.getByTestId("work-tool-group-read-r1")
    const searchGroup = view.getByTestId("work-tool-group-search-s1")
    expect(readGroup).toHaveTextContent("Read 2 files")
    expect(searchGroup).toHaveTextContent("Searched 2 queries")
    expect(view.queryByTestId("work-tool-call-r1")).toBeNull()
    expect(view.queryByTestId("work-tool-call-s1")).toBeNull()

    // Edit and single read remain individual rows
    expect(view.getByTestId("work-tool-call-e1")).toBeInTheDocument()
    expect(view.getByTestId("work-tool-call-r_solo")).toBeInTheDocument()

    // Clicking read group expands its individual ToolCallRow items
    const readGroupBtn = readGroup.querySelector("button")!
    expect(readGroupBtn).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(readGroupBtn)
    expect(readGroupBtn).toHaveAttribute("aria-expanded", "true")
    expect(view.getByTestId("work-tool-call-r1")).toBeInTheDocument()
    expect(view.getByTestId("work-tool-call-r2")).toBeInTheDocument()
    expect(view.getByTestId("work-tool-call-r3")).toBeInTheDocument()
  })

  it("retains substantive intermediate replies outside work folds while keeping short intermediate notes folded", () => {
    const substantive = "## Diagnosis\nFound the stale virtualizer height cache entry."
    const view = render(
      <WorkTurnBlocks
        messageId="m_segments"
        status="completed"
        durationMs={5000}
        blocks={[
          { kind: "tool_call", callId: "c1", name: "Read", category: "read", target: "src/a.ts", status: "completed" },
          { kind: "text", text: "Checking one more file…" },
          { kind: "tool_call", callId: "c2", name: "Read", category: "read", target: "src/b.ts", status: "completed" },
          { kind: "text", text: substantive },
          { kind: "tool_call", callId: "c3", name: "Bash", category: "command", target: "pnpm test", status: "completed" },
          { kind: "text", text: "Final answer." },
        ]}
      />,
    )

    // Both substantive intermediate reply and final answer render outside folds; short note stays folded
    const bodies = view.getAllByTestId("mock-message-body")
    expect(bodies.map((el) => el.textContent)).toEqual([substantive, "Final answer."])
    expect(view.queryByText("Checking one more file…")).toBeNull()

    // Two separate work folds surround the retained substantive reply
    const toggles = view.getAllByTestId("work-turn-fold-toggle")
    expect(toggles).toHaveLength(2)
    expect(toggles[0]).toHaveTextContent("Worked")
    expect(toggles[1]).toHaveTextContent("Worked for 5s")
  })

  it("passes attachments to mid-turn substantive prose segments so inline [alook-html-preview] renders before trailing tools and final summary", () => {
    const midPreview = "## Preview\n[alook-html-preview](att-html-mid)"
    const view = render(
      <WorkTurnBlocks
        messageId="m_mid_html"
        status="completed"
        attachments={[
          {
            id: "att-html-mid",
            kind: "file",
            name: "demo.html",
            size: "1 KB",
            contentType: "text/html",
            url: "/api/community/channels/wt-1/attachments/att-html-mid",
          },
        ]}
        blocks={[
          { kind: "tool_call", callId: "c1", name: "Bash", category: "command", target: "upload demo.html", status: "completed" },
          { kind: "text", text: midPreview },
          { kind: "tool_call", callId: "c2", name: "Bash", category: "command", target: "verify output", status: "completed" },
          { kind: "text", text: "All checks passed." },
        ]}
      />,
    )

    const bodies = view.getAllByTestId("mock-message-body")
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.textContent).toBe(midPreview)
    expect(bodies[0]).toHaveAttribute("data-attachment-ids", "att-html-mid")
    expect(bodies[1]?.textContent).toBe("All checks passed.")
    expect(bodies[1]).toHaveAttribute("data-attachment-ids", "att-html-mid")
  })

  it("strips leading blank lines from assistant prose/fallback text and renders tool-name-only rows without expand chevrons", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_clean_gap"
        status="completed"
        blocks={[
          { kind: "reasoning", text: "\n\nChecking files carefully." },
          { kind: "tool_call", callId: "t_bash", name: "Bash", category: "command", status: "completed", durationMs: 80 },
          { kind: "tool_call", callId: "t_read", name: "Read", category: "read", status: "completed", durationMs: 20 },
          { kind: "tool_call", callId: "t_edit", name: "Edit", category: "edit", status: "completed", durationMs: 40 },
          { kind: "text", text: "\n\nIndividual quota reached." },
        ]}
      />,
    )

    // Leading blank lines stripped from visible prose and no redundant pt-0.5 on container
    const body = view.getByTestId("mock-message-body")
    expect(body.textContent).toBe("Individual quota reached.")
    expect(view.container.firstElementChild?.className).not.toContain("pt-0.5")

    // Expand trace fold: tool-name-only rows display clear tool names as non-expandable single lines
    fireEvent.click(view.getByTestId("work-turn-fold-toggle"))
    const bashRow = view.getByTestId("work-tool-call-t_bash")
    expect(bashRow).toHaveTextContent("Ran")
    expect(bashRow).toHaveTextContent("Bash")
    expect(bashRow.querySelector("button")).toBeNull()

    const readRow = view.getByTestId("work-tool-call-t_read")
    expect(readRow).toHaveTextContent("Read")
    expect(readRow.textContent).not.toContain("ReadRead")
    expect(readRow.querySelector("button")).toBeNull()

    const editRow = view.getByTestId("work-tool-call-t_edit")
    expect(editRow).toHaveTextContent("Edited")
    expect(editRow).toHaveTextContent("Edit")
    expect(editRow.querySelector("button")).toBeNull()
  })

  it("formats live tool status across read, edit, and search categories with and without targets", () => {
    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "r1", name: "Read", category: "read", target: "/repo/src/a.ts", status: "running" }, "/repo"),
    ).toBe("Reading src/a.ts")
    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "r2", name: "Read", category: "read", status: "running" }),
    ).toBe("Running Read")
    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "r3", name: "", category: "read", status: "running" }),
    ).toBe("Reading file")

    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "e1", name: "Edit", category: "edit", target: "/repo/src/b.ts", status: "running" }, "/repo"),
    ).toBe("Editing src/b.ts")
    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "e2", name: "Edit", category: "edit", status: "running" }),
    ).toBe("Running Edit")
    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "e3", name: "", category: "edit", status: "running" }),
    ).toBe("Editing file")

    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "s1", name: "Grep", category: "search", status: "running" }),
    ).toBe("Running Grep")
    expect(
      formatLiveToolStatus({ kind: "tool_call", callId: "s2", name: "", category: "search", status: "running" }),
    ).toBe("Searching")
  })

  it("forwards canonical MessageBody authorId, piiSpans, onOpenProfile, and perspective props, and drops piiSpans when text is split or stripped", () => {
    const onOpenProfile = vi.fn()
    const exactText = "Ping @alice#1001 in #general"
    const view = render(
      <WorkTurnBlocks
        messageId="m_canonical"
        status="completed"
        authorId="u_owner"
        fallbackText={exactText}
        piiSpans={[{ start: 0, end: 4, filterName: "token" }]}
        onOpenProfile={onOpenProfile}
        perspective="recipient"
        blocks={[{ kind: "text", text: exactText }]}
      />,
    )
    const body = view.getByTestId("mock-message-body")
    expect(body).toHaveAttribute("data-author-id", "u_owner")
    expect(body).toHaveAttribute("data-pii-count", "1")
    expect(body).toHaveAttribute("data-has-open-profile", "true")
    expect(body).toHaveAttribute("data-perspective", "recipient")
    fireEvent.click(body)
    expect(onOpenProfile).toHaveBeenCalledExactlyOnceWith("u_mentioned")

    // When leading blank lines are stripped so rendered text !== fallbackText, piiSpans MUST NOT misalign
    view.rerender(
      <WorkTurnBlocks
        messageId="m_stripped"
        status="completed"
        authorId="u_owner"
        fallbackText={`\n\n${exactText}`}
        piiSpans={[{ start: 0, end: 4, filterName: "token" }]}
        onOpenProfile={onOpenProfile}
        perspective="recipient"
        blocks={[{ kind: "text", text: `\n\n${exactText}` }]}
      />,
    )
    expect(view.getByTestId("mock-message-body")).toHaveAttribute("data-pii-count", "0")
  })

  it("constrains WorkLiveTurnRow and WorkTurnRow grid tracks with min-w-0 and minmax(0, 1fr) while streaming collapsed thoughts", () => {
    const channelId = "ch_stream_overflow"
    const longToken = `Investigating_${"superlongsegmentwithoutspaces".repeat(6)}`
    const thread: WorkThreadSummary = {
      channelId,
      projectId: null,
      title: "Streaming overflow check",
      machineId: "m_1",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      cwd: "/tmp/work",
      gitBranch: null,
      status: "running",
      activeTurnId: "turn_overflow",
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      lastMessageAt: null,
      updatedAt: "2026-12-16T00:00:00.000Z",
      createdAt: "2026-12-16T00:00:00.000Z",
      queuedPrompts: [],
      pendingInput: null,
      subagents: [],
    }
    act(() => {
      workStreamStore.setState((prev) => {
        const next = new Map(prev)
        next.set(channelId, {
          channelId,
          turnId: "turn_overflow",
          streamSeq: 1,
          startedAtMs: Date.now() - 2000,
          blocks: [{ kind: "reasoning", text: longToken }],
          pendingInput: null,
          subagents: [],
          needsHydration: false,
          bufferedPatches: [],
          optimisticPending: false,
        })
        return next
      })
    })

    try {
      const view = render(
        <WorkLiveTurnRow channelId={channelId} thread={thread} isMobile />,
      )

      const liveTurn = view.getByTestId("work-live-turn")
      expect(liveTurn).toHaveClass("alook-work-turn-shell")
      const innerGridChild = liveTurn.firstElementChild as HTMLElement
      expect(innerGridChild).toHaveClass("min-w-0")
      expect(innerGridChild).not.toHaveClass("overflow-hidden")

      const workTurnRow = liveTurn.querySelector<HTMLElement>(".group\\/work-turn")!
      expect(workTurnRow).toHaveClass("min-w-0")

      const fold = liveTurn.querySelector('[data-slot="work-turn-fold"]')!
      const toggle = view.getByTestId("work-turn-fold-toggle")
      const ticker = liveTurn.querySelector('[data-slot="work-live-ticker"]')!
      expect(fold).toHaveClass("min-w-0")
      expect(toggle).toHaveAttribute("aria-expanded", "false")
      expect(ticker).toHaveClass("min-w-0", "truncate")
      expect(fold.querySelector(".alook-work-expand-grid")).toBeNull()
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute("aria-expanded", "true")
      const expandGrid = fold.querySelector<HTMLElement>(".alook-work-expand-grid")
      expect(expandGrid).toHaveAttribute("data-open", "true")
      expect(expandGrid?.querySelector(".alook-work-expand-inner")).toBeTruthy()
    } finally {
      act(() => {
        workStreamStore.setState((prev) => {
          const next = new Map(prev)
          next.delete(channelId)
          return next
        })
      })
    }
  })
})
