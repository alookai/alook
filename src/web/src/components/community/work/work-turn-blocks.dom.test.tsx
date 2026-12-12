import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { WorkTurnBlocks } from "./work-turn-blocks"

vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: ({ text }: { text: string }) => <div data-testid="mock-message-body">{text}</div>,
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
    // Top-level toggles match MutedSystemEventFoldRow (h-5 -mx-1 px-1); nested rows inside border-l do not bleed left
    expect(groupToggle.className).toContain("h-5")
    expect(groupToggle.className).toContain("-mx-1")
    expect(nestedRowBtn.className).toContain("h-5")
    expect(nestedRowBtn.className).not.toContain("-mx-1")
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
    expect(cmdBtn.className).toContain("h-5")
    expect(cmdBtn.className).toContain("-mx-1")
    expect(cmdBtn.className).toContain("px-1")
    expect(cmdBtn.className).not.toContain("w-full")
    expect(view.getByText("Stopped")).toBeInTheDocument()
  })
})
