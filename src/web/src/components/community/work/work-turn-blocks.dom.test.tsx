import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { WorkTurnBlocks } from "./work-turn-blocks"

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

    // Consecutive tool calls collapse into one compact summary line; diff & command output stay hidden by default
    const groupToggle = view.getByTestId("work-tool-group-toggle")
    expect(groupToggle).toHaveTextContent("3 steps")
    expect(groupToggle).toHaveTextContent("Read 1, Edited 1, Ran 1")
    expect(view.queryByText("+new")).toBeNull()
    expect(view.queryByText("12 passed")).toBeNull()

    // Expanding the group reveals compact 1-line tool rows; clicking an individual row reveals its diff
    fireEvent.click(groupToggle)
    const nestedRowBtn = view.getByTestId("work-tool-call-c2").querySelector("button")!
    expect(view.getByTestId("work-tool-call-c2")).toHaveTextContent("Edited")
    // Mobile keeps >=36px touch targets (min-h-9 py-1.5 max-w-full); desktop matches MutedSystemEventFoldRow (sm:h-5 -mx-1 px-1)
    expect(groupToggle.classList.contains("min-h-9")).toBe(true)
    expect(groupToggle.classList.contains("sm:h-5")).toBe(true)
    expect(groupToggle.classList.contains("max-w-full")).toBe(true)
    expect(groupToggle.classList.contains("-mx-1")).toBe(true)
    expect(nestedRowBtn.classList.contains("min-h-9")).toBe(true)
    expect(nestedRowBtn.classList.contains("sm:h-5")).toBe(true)
    expect(nestedRowBtn.classList.contains("-mx-1")).toBe(false)
    expect(view.queryByText("+new")).toBeNull()
    fireEvent.click(nestedRowBtn)
    expect(view.getByText("+new")).toBeInTheDocument()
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
    expect(cmdBtn.classList.contains("min-h-9")).toBe(true)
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

  it("renders streaming and failed states with mobile-safe row sizing and wrapping", () => {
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
    const streamingRow = view.container.querySelector('[data-slot="work-turn-streaming"]')!
    const reasoningRow = view.container.querySelector('[data-slot="work-reasoning"]')!
    expect(streamingRow.compareDocumentPosition(reasoningRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(streamingRow.classList.contains("min-h-7")).toBe(true)
    expect(streamingRow.classList.contains("sm:h-5")).toBe(true)
    const failedRow = view.container.querySelector('[data-slot="work-turn-failed"]')!
    expect(failedRow.classList.contains("min-w-0")).toBe(true)
    expect(failedRow).toHaveTextContent("Connection reset before streaming completed")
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
    const bodyEl = toggleFull.previousElementSibling!
    expect(bodyEl.classList.contains("line-clamp-3")).toBe(true)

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
})
