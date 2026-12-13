import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { WorkTurnBlocks } from "./work-turn-blocks"
import { WorkTurnRetryContext } from "./work-turn-retry-context"

vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: ({ text, streaming }: { text: string; streaming?: boolean }) => (
    <div data-testid="mock-message-body" data-streaming={streaming ? "true" : "false"}>{text}</div>
  ),
}))

describe("WorkTurnBlocks (Route B compact tool hierarchy)", () => {
  it("shows reasoning and final reply prominently while folding consecutive tool calls into one compact row", () => {
    const view = render(
      <WorkTurnBlocks
        messageId="m_1"
        status="completed"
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

    // Reasoning and final reply are visible immediately without clicking
    expect(view.getByText("Checking scroll bounds before editing.")).toBeInTheDocument()
    expect(view.getByText("Fixed the offset and verified all tests pass.")).toBeInTheDocument()

    // Consecutive tool calls collapse into one compact summary line with · dividers, mono duration, and trailing chevron
    const groupToggle = view.getByTestId("work-tool-group-toggle")
    expect(groupToggle).toHaveTextContent("3 steps")
    expect(groupToggle).toHaveTextContent("·")
    expect(groupToggle).toHaveTextContent("Read 1, Edited 1, Ran 1")
    expect(groupToggle).toHaveTextContent("1.6s")
    expect(groupToggle.querySelector("span.font-mono.tabular-nums:last-of-type, span.font-mono")).toBeTruthy()
    // Trailing chevron on Thought and ToolCallGroup, and Brain icon (no stock Sparkles)
    const thoughtBtn = view.getByRole("button", { name: "Thought" })
    expect(thoughtBtn.querySelector("svg.lucide-sparkles")).toBeNull()
    expect(thoughtBtn.lastElementChild?.tagName.toLowerCase()).toBe("svg")
    expect(groupToggle.lastElementChild?.tagName.toLowerCase()).toBe("svg")
    // Narrative prose is capped at max-w-[72ch]
    const proseWrapper = view.getByTestId("mock-message-body").parentElement!
    expect(proseWrapper.classList.contains("max-w-[72ch]")).toBe(true)
    expect(view.queryByText("+new")).toBeNull()
    expect(view.queryByText("12 passed")).toBeNull()

    // Expanding the group reveals compact 1-line tool rows; clicking an individual row reveals its diff
    fireEvent.click(groupToggle)
    const nestedRowBtn = view.getByTestId("work-tool-call-c2").querySelector("button")!
    expect(view.getByTestId("work-tool-call-c2")).toHaveTextContent("Edited")
    // Mobile keeps >=44px touch targets (min-h-11 py-1.5 max-w-full); desktop matches MutedSystemEventFoldRow (sm:h-5 -mx-1 px-1)
    expect(groupToggle.classList.contains("min-h-11")).toBe(true)
    expect(groupToggle.classList.contains("sm:h-5")).toBe(true)
    expect(groupToggle.classList.contains("max-w-full")).toBe(true)
    expect(groupToggle.classList.contains("-mx-1")).toBe(true)
    expect(nestedRowBtn.classList.contains("min-h-11")).toBe(true)
    expect(nestedRowBtn.classList.contains("sm:h-5")).toBe(true)
    expect(nestedRowBtn.classList.contains("-mx-1")).toBe(true)
    expect(nestedRowBtn.lastElementChild?.tagName.toLowerCase()).toBe("svg")
    expect(view.queryByText("+new")).toBeNull()
    fireEvent.click(nestedRowBtn)
    const addedLine = view.getByText("+new")
    const removedLine = view.getByText("-old")
    expect(addedLine).toBeInTheDocument()
    expect(addedLine).toHaveAttribute("data-diff-line", "add")
    expect(removedLine).toHaveAttribute("data-diff-line", "remove")
    expect(removedLine.className).toContain("dark:bg-destructive/22")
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
    const cmdBtn = view.getByTestId("work-tool-call-c_cmd").querySelector("button")!
    expect(cmdBtn.classList.contains("min-h-11")).toBe(true)
    expect(cmdBtn.classList.contains("sm:h-5")).toBe(true)
    expect(cmdBtn.classList.contains("max-w-full")).toBe(true)
    expect(cmdBtn.classList.contains("-mx-1")).toBe(true)
    expect(cmdBtn.classList.contains("px-1")).toBe(true)
    expect(cmdBtn.classList.contains("w-full")).toBe(false)
    expect(view.getByText("Stopped")).toBeInTheDocument()
    const stoppedRow = view.container.querySelector('[data-slot="work-turn-interrupted"]')!
    expect(stoppedRow.classList.contains("min-h-7")).toBe(true)
    expect(stoppedRow.classList.contains("sm:h-5")).toBe(true)
  })

  it("deduplicates WorkRunningBars when a child reasoning/tool block is live and renders top streaming row when idle", () => {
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
    // Trailing streaming reasoning already renders WorkRunningBars -> suppress duplicate top work-turn-streaming row
    expect(view.container.querySelector('[data-slot="work-turn-streaming"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="work-reasoning"]')).toBeTruthy()
    const failedRow = view.container.querySelector('[data-slot="work-turn-failed"]')!
    expect(failedRow.classList.contains("min-w-0")).toBe(true)
    expect(failedRow).toHaveTextContent("Connection reset before streaming completed")

    // When blocks is empty (or no child block is running/thinking), top work-turn-streaming row renders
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

  it("never prepends work-turn-streaming above existing blocks across reasoning, tools, text_delta, and waiting_input transitions", () => {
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
      expect(root.firstElementChild).toHaveAttribute("data-slot", "work-reasoning")
    }
  })

  it("clamps >240 char reasoning with Show full thought toggle and collapses reasoning body", () => {
    const longThought = "Inspecting work-thread layout geometry across every mobile breakpoint. ".repeat(6)
    expect(longThought.length).toBeGreaterThan(240)
    const view = render(
      <WorkTurnBlocks
        messageId="m_reason"
        status="completed"
        blocks={[{ kind: "reasoning", text: longThought }]}
      />,
    )

    const toggleFull = view.getByRole("button", { name: "Show full thought" })
    expect(toggleFull).toBeInTheDocument()
    expect(toggleFull.classList.contains("min-h-11")).toBe(true)
    const bodyEl = toggleFull.previousElementSibling!
    expect(bodyEl.classList.contains("line-clamp-3")).toBe(true)
    expect(bodyEl.classList.contains("max-w-[72ch]")).toBe(true)

    fireEvent.click(toggleFull)
    expect(view.getByRole("button", { name: "Show less" })).toBeInTheDocument()
    expect(bodyEl.classList.contains("line-clamp-3")).toBe(false)

    // Collapsing Thought header hides reasoning body
    const thoughtHeader = view.getByRole("button", { name: "Thought" })
    fireEvent.click(thoughtHeader)
    expect(thoughtHeader).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByRole("button", { name: "Show less" })).toBeNull()
  })

  it("renders running and error tool rows, default failed message, lazy diff split only when open, and streaming MessageBody tail", () => {
    const diffPreview = "-const a = 1\n+const a = 2\n+const b = 3"
    const splitSpy = vi.spyOn(String.prototype, "split")
    try {
      const view = render(
        <WorkTurnBlocks
          messageId="m_rich"
          streaming
          status="failed"
          blocks={[
            { kind: "text", text: "Earlier settled paragraph." },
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

      // Active tail text block gets streaming=true; earlier text block gets streaming=false
      const bodies = view.getAllByTestId("mock-message-body")
      expect(bodies).toHaveLength(2)
      expect(bodies[0]).toHaveAttribute("data-streaming", "false")
      expect(bodies[1]).toHaveAttribute("data-streaming", "true")

      // Running tool call renders verb "Running" and stays visible outside collapsed group
      expect(view.getByTestId("work-tool-call-c_run")).toHaveTextContent("Running")
      // Default failed banner message when error prop is omitted
      expect(view.container.querySelector('[data-slot="work-turn-failed"]')).toHaveTextContent("Turn failed")

      // Diff preview was NOT split while group & row are collapsed
      const callsBeforeOpen = splitSpy.mock.instances.filter((v) => v === diffPreview).length
      expect(callsBeforeOpen).toBe(0)

      // Expand completed group -> still collapsed at row level -> still 0 splits
      fireEvent.click(view.getByRole("button", { name: /2 steps/ }))
      expect(view.getByTestId("work-tool-call-c_err")).toHaveTextContent("Failed")
      const callsAfterGroupExpand = splitSpy.mock.instances.filter((v) => v === diffPreview).length
      expect(callsAfterGroupExpand).toBe(0)

      // Opening the edit row splits diff preview on demand
      fireEvent.click(view.getByTestId("work-tool-call-c_edit").querySelector("button")!)
      expect(view.getByText("+const b = 3")).toBeInTheDocument()
      const callsAfterRowOpen = splitSpy.mock.instances.filter((v) => v === diffPreview).length
      expect(callsAfterRowOpen).toBe(1)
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
    expect(retryButtons[0]!.classList.contains("min-h-11")).toBe(true)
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

      // Already-open Thought must NOT animate on initial mount / virtualizer scroll-in
      expect(animate).not.toHaveBeenCalled()

      // Collapsing then reopening Thought triggers 180ms continuity WAAPI reveal
      const thoughtBtn = view.getByRole("button", { name: "Thought" })
      fireEvent.click(thoughtBtn)
      expect(animate).not.toHaveBeenCalled()
      fireEvent.click(thoughtBtn)
      expect(animate).toHaveBeenCalledTimes(1)
      expect(animate.mock.calls[0]?.[1]).toEqual({
        duration: 180,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      })

      // Expanding ToolCallGroup and opening ToolCallRow each trigger continuity WAAPI reveal
      fireEvent.click(view.getByTestId("work-tool-group-toggle"))
      expect(animate).toHaveBeenCalledTimes(2)
      fireEvent.click(view.getByTestId("work-tool-call-cm2").querySelector("button")!)
      expect(animate).toHaveBeenCalledTimes(3)
      expect(animate.mock.calls[2]?.[1]).toEqual({
        duration: 180,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      })

      // Unmount cancels and detaches every paired finish/cancel listener
      view.unmount()
      expect(listeners.get("finish")?.size ?? 0).toBe(0)
      expect(listeners.get("cancel")?.size ?? 0).toBe(0)
    } finally {
      matchMediaSpy.mockRestore()
      HTMLElement.prototype.animate = originalAnimate
    }
  })
})
