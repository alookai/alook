import { afterEach, describe, expect, it, vi } from "vitest"
import {
  expectEmbedModeHiddenChrome,
  expectResponsiveComparisonRows,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { SESSION_VIEWER_FAQS } from "@/lib/tools/session-viewer-guide"
import ClaudeCodeSessionViewerPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("ClaudeCodeSessionViewerPage", () => {
  it("exports canonical SEO metadata for /tools/claude-code-session-viewer", () => {
    expect(metadata.title).toEqual({
      absolute: "Claude Code Session Viewer & Secret Redactor (JSONL) — Alook",
    })
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/claude-code-session-viewer")
    expect(String(metadata.description).length).toBeLessThanOrEqual(155)
  })

  it("renders hero stamp, preloaded redacted sample 1 timeline, 6 FAQs, and 3-level BreadcrumbList JSON-LD", () => {
    const { container } = render(<ClaudeCodeSessionViewerPage />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("Claude Code session viewer")
    expect(heading.querySelectorAll('[data-slot="hand-accent"]')).toHaveLength(1)

    const stamp = container.querySelector('[data-slot="tool-local-free-stamp"]')
    expect(stamp).not.toBeNull()
    expect(stamp).toHaveTextContent("100% LOCAL & FREE")
    expect(stamp).toHaveTextContent("IN BROWSER · ZERO UPLOAD")
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("stat-turns")).toHaveTextContent("3")
    expect(screen.getByTestId("stat-tools")).toHaveTextContent("3")
    expect(screen.getByTestId("stat-redacted")).toHaveTextContent("8 secrets redacted")

    const turnRedactedSum = screen
      .getAllByTestId("session-turn")
      .reduce((sum, node) => {
        const badge = [...node.querySelectorAll('[data-slot="badge"]')].find((el) =>
          /^\d+ redacted$/.test(el.textContent?.trim() ?? ""),
        )
        return sum + (badge ? Number.parseInt(badge.textContent ?? "0", 10) : 0)
      }, 0)
    expect(turnRedactedSum).toBe(8)

    const pills = container.querySelectorAll('[data-slot="redacted-pill"]')
    expect(pills.length).toBeGreaterThanOrEqual(3)
    expect(screen.getByTestId("session-timeline").textContent).not.toContain("sk-ant-api03")

    // Inline backtick code renders cleanly as <code> in turn prose (no literal backticks)
    const timeline = screen.getByTestId("session-timeline")
    const turnProse = Array.from(timeline.querySelectorAll("p"))
    expect(turnProse.some((p) => Array.from(p.querySelectorAll("code")).some((c) => c.textContent === "await req.text()"))).toBe(true)
    for (const p of turnProse) expect(p.textContent).not.toContain("`")

    const inspectBridge = screen.getByTestId("session-inspect-bridge")
    expect(inspectBridge.querySelector('a[href="/download"]')).toHaveTextContent("Connect your local agents free on Alook")
    expect(screen.getByTestId("session-quick-export-btn")).toHaveTextContent("Export PR / Handoff")

    expectSingleRowTablists()
    expectResponsiveComparisonRows(container, 3, {
      checkTableFixed: true,
      checkSecondColBreak: true,
    })

    // Viewport-neutral footnote + Alook local privacy hard-block wording (while preserving export redaction copy)
    const visibleText = container.textContent ?? ""
    expect(visibleText).toContain("upload area above")
    expect(visibleText).not.toMatch(/\bleft card above\b/i)
    expect(SESSION_VIEWER_FAQS[5].answer).toContain("block messages containing sensitive text before they leave your computer")
    expect(SESSION_VIEWER_FAQS[5].answer).not.toMatch(/\bscrub\b/i)
    expect(SESSION_VIEWER_FAQS[3].answer).toContain("scrubs Anthropic keys")

    for (const faq of SESSION_VIEWER_FAQS) {
      expect(screen.getByText(faq.question)).toBeInTheDocument()
    }

    expectToolJsonLd(container, { breadcrumbLength: 3 })
  })

  it("toggles redaction rules, applies custom terms, filters turns, and switches samples via dropdown", async () => {
    render(<ClaudeCodeSessionViewerPage />)

    const secretsBefore = Number(screen.getByTestId("redaction-count-secrets").textContent)
    expect(secretsBefore).toBeGreaterThanOrEqual(3)

    fireEvent.click(screen.getByRole("checkbox", { name: "API keys & tokens" }))
    expect(screen.getByTestId("redaction-count-secrets")).toHaveTextContent("0")
    expect(screen.getByTestId("session-timeline").textContent).toContain("sk-ant-api03")

    fireEvent.click(screen.getByRole("checkbox", { name: "API keys & tokens" }))
    expect(Number(screen.getByTestId("redaction-count-secrets").textContent)).toBe(secretsBefore)

    fireEvent.change(screen.getByLabelText("Custom terms (comma-separated)"), {
      target: { value: "Stripe, HMAC" },
    })
    expect(Number(screen.getByTestId("redaction-count-custom").textContent)).toBeGreaterThanOrEqual(2)

    fireEvent.click(screen.getByRole("tab", { name: "Prompts" }))
    expect(screen.getAllByTestId("session-turn")).toHaveLength(1)

    fireEvent.click(screen.getByRole("tab", { name: "All" }))
    expect(screen.getAllByTestId("session-turn")).toHaveLength(3)

    fireEvent.click(screen.getByTestId("session-samples-trigger"))
    const items = await screen.findAllByRole("menuitem")
    expect(items).toHaveLength(4)
    fireEvent.click(screen.getByRole("menuitem", { name: /Clean feature PR session/i }))
    expect(screen.getByTestId("stat-redacted")).toHaveTextContent("0 secrets redacted")

    // Inline backticks format into <code> inside turn text & thinking <p>, stay literal in <pre> tool I/O, and preserve redaction pills
    const customJsonl = [
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "Inspect `rawBody` before verifying sk-ant-api03-abcdefghijklmnop1234567890" },
            { type: "text", text: "Call `await req.text()` with key sk-ant-api03-abcdefghijklmnop1234567890." },
            { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "echo `uname -a`" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok `literal`" }] },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Edited `/Users/alice/app/a.ts` and ran `pnpm test`" }],
        },
      }),
    ].join("\n")
    fireEvent.change(screen.getByLabelText("Paste or drop a Claude Code / Codex .jsonl file"), {
      target: { value: customJsonl },
    })
    const timeline = screen.getByTestId("session-timeline")
    const turns = screen.getAllByTestId("session-turn")
    const firstTurnCodes = Array.from(turns[0].querySelectorAll("p code")).map((n) => n.textContent)
    expect(firstTurnCodes).toEqual(["await req.text()", "rawBody"])
    expect(turns[0].querySelectorAll('p [data-slot="redacted-pill"]').length).toBe(2)

    // Redacted path inside backticks followed by a second code span keeps plain prose outside <code> with zero stray backticks
    const secondTurnP = turns[1].querySelector("p")!
    const secondTurnCodes = Array.from(secondTurnP.querySelectorAll("code"))
    expect(secondTurnCodes.map((n) => n.textContent)).toEqual(["/Users/[REDACTED]/app/a.ts", "pnpm test"])
    expect(secondTurnCodes[0].querySelector('[data-slot="redacted-pill"]')?.textContent).toBe("[REDACTED]")
    expect(secondTurnP.textContent).toBe("Edited /Users/[REDACTED]/app/a.ts and ran pnpm test")
    expect(secondTurnP.textContent).not.toContain("`")

    const preBlocks = Array.from(timeline.querySelectorAll("pre"))
    expect(preBlocks.length).toBe(2)
    expect(preBlocks[0].querySelector("code")).toBeNull()
    expect(preBlocks[0].textContent).toContain("`uname -a`")
    expect(preBlocks[1].querySelector("code")).toBeNull()
    expect(preBlocks[1].textContent).toContain("`literal`")
  })

  it("switches to Export for Team sub-tabs, copies/downloads redacted artifacts, and shows embed snippet", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => "blob:mock-session")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    render(<ClaudeCodeSessionViewerPage />)

    fireEvent.click(screen.getByTestId("session-quick-export-btn"))
    expectSingleRowTablists()
    expect(screen.getByTestId("export-redacted-badge").textContent).toContain("8 items scrubbed")
    expect(screen.getByTestId("session-export-preview").textContent).toContain("# AI Coding Session Transcript (Redacted)")
    expect(screen.getByTestId("session-export-preview").textContent).not.toContain("sk-ant-api03")

    fireEvent.click(screen.getByRole("tab", { name: "HTML" }))
    expect(screen.getByTestId("session-export-preview").textContent).toContain("<!doctype html>")

    fireEvent.click(screen.getByRole("tab", { name: "Handoff" }))
    expect(screen.getByTestId("session-export-preview").textContent).toContain("# Session Handoff Context (Redacted)")

    fireEvent.click(screen.getByRole("button", { name: /^Copy$/i }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/i })).toBeInTheDocument())

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole("button", { name: /^Download$/i }))
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1000)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-session")
    } finally {
      vi.useRealTimers()
    }

    const snippet = screen.getByTestId("session-viewer-embed-snippet").textContent ?? ""
    expect(snippet).toContain('allow="clipboard-write"')
    expect(snippet).toContain("https://alook.ai/tools/claude-code-session-viewer?embed=1")
  })

  it("hides site chrome and guide in ?embed=1 mode and displays attribution footer", () => {
    window.history.replaceState({}, "", "/tools/claude-code-session-viewer?embed=1")
    const { container } = render(<ClaudeCodeSessionViewerPage />)

    expectEmbedModeHiddenChrome(container, {
      hideStamp: true,
      attributionName: /Powered by Alook Session Viewer/i,
      attributionHref: "https://alook.ai/tools/claude-code-session-viewer",
    })
    expect(screen.queryByTestId("session-inspect-bridge")).toBeNull()
  })

  it("supports mode tab switching, file upload, clearing to empty hint, and no-match filter empty state", async () => {
    const { container } = render(<ClaudeCodeSessionViewerPage />)

    // Switch mode via top tabs
    fireEvent.click(screen.getByRole("tab", { name: "Export for Team" }))
    expect(screen.getByTestId("session-export-preview")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("tab", { name: "Inspect & Redact" }))

    // Upload a .jsonl session file
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    const clickSpy = vi.spyOn(fileInput, "click")
    fireEvent.click(screen.getByRole("button", { name: /Upload \.jsonl/i }))
    expect(clickSpy).toHaveBeenCalledTimes(1)

    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: "Uploaded prompt check" },
    })
    const file = new File([line], "trace.jsonl", { type: "text/plain" })
    Object.defineProperty(file, "text", { value: async () => line })
    fireEvent.change(fileInput, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByTestId("session-timeline")).toHaveTextContent("Uploaded prompt check"))

    // Filter to Redacted when zero redactions exist -> no-match empty message
    fireEvent.click(screen.getByRole("tab", { name: "Redacted" }))
    expect(screen.getByText(/No turns match the current filter/i)).toBeInTheDocument()

    // Clear resets editor and displays no-input hint
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }))
    expect(screen.getByText(/Paste a Claude Code or Codex \.jsonl log on the left/i)).toBeInTheDocument()
  })
})
