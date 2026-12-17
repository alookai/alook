import { expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { BotPiiPlayground } from "./bot-pii-playground"

const EMAIL = ["alex", "example.com"].join("@")

it("runs only nonempty input, escapes HTML, and handles running/error states", () => {
  const onRun = vi.fn(), onValueChange = vi.fn()
  const view = render(<BotPiiPlayground value="" onValueChange={onValueChange} onRun={onRun} pending={false} />)
  expect(screen.getByRole("button", { name: "Run test" })).toBeDisabled()
  expect(screen.getByText("Run a test to see if your filters block this draft.")).toBeVisible()

  fireEvent.change(screen.getByLabelText("Message to test"), { target: { value: "private sample" } })
  expect(onValueChange).toHaveBeenCalledWith("private sample")

  view.rerender(
    <BotPiiPlayground
      value="Send <script>secret</script> now"
      onValueChange={onValueChange}
      onRun={onRun}
      pending={false}
      result="Send [REDACTED_SECRET] now"
      triggeredFilters={[{ id: "custom", name: "<b>Custom</b>" }]}
    />,
  )
  fireEvent.click(screen.getByRole("button", { name: "Run test" }))
  expect(onRun).toHaveBeenCalledOnce()
  expect(view.container.querySelector("script")).toBeNull()
  expect(view.container.querySelector("b")).toBeNull()
  expect(screen.getByTestId("pii-blocked-preview")).toHaveTextContent("Send <script>secret</script> now")
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("<b>Custom</b>")

  view.rerender(<BotPiiPlayground value="private sample" onValueChange={onValueChange} onRun={onRun} pending />)
  expect(view.container.querySelector('[data-phase="running"]')).not.toBeNull()
  expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled()
  expect(screen.getByRole("status")).toHaveTextContent("Checking on your computer")
  expect(screen.queryByTestId("pii-verdict")).toBeNull()

  view.rerender(<BotPiiPlayground value="private sample" onValueChange={onValueChange} onRun={onRun} pending={false} error="Could not run filters. Try again." />)
  expect(view.container.querySelector('[data-phase="error"]')).not.toBeNull()
  expect(screen.getByRole("alert")).toHaveTextContent("Try again")
  expect(screen.queryByTestId("pii-verdict")).toBeNull()
})

it("shows Blocked locally with highlighted original spans and zero fake [REDACTED_*] output", () => {
  const value = `Contact Alex at ${EMAIL} or 555-019-2834. Token: DEMO_API_TOKEN_PLACEHOLDER_0000.`
  const result = "Contact Alex at [REDACTED_EMAIL] or [REDACTED_PHONE]. Token: [REDACTED_SECRET]."
  const triggeredFilters = [
    { id: "builtin.emails", name: "Email addresses" },
    { id: "builtin.phones", name: "Phone numbers" },
    { id: "builtin.secrets", name: "Keys" },
  ]
  const view = render(
    <BotPiiPlayground
      value={value}
      onValueChange={vi.fn()}
      onRun={vi.fn()}
      pending={false}
      result={result}
      triggeredFilters={triggeredFilters}
    />,
  )
  const verdict = screen.getByTestId("pii-verdict")
  expect(verdict).toHaveAttribute("data-verdict", "blocked")
  expect(verdict).toHaveTextContent("Blocked locally")
  expect(verdict).toHaveTextContent("won’t send")
  expect(verdict.textContent).not.toContain("[REDACTED_")
  expect(verdict.textContent).not.toContain("[EMAIL]")

  const flagged = Array.from(view.container.querySelectorAll("mark[data-flagged]")).map(el => el.textContent)
  expect(flagged).toEqual([EMAIL, "555-019-2834", "DEMO_API_TOKEN_PLACEHOLDER_0000"])
  expect(screen.getByTestId("pii-blocked-preview")).toHaveTextContent(value)
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Email addresses")
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Phone numbers")
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Keys")
})

it("shows Allowed when no filters match and handles 0-enabled-filters idle prompt", () => {
  const view = render(
    <BotPiiPlayground
      value=""
      onValueChange={vi.fn()}
      onRun={vi.fn()}
      enabledFilterCount={0}
      pending={false}
    />,
  )
  expect(screen.getByText("Turn on a filter to start blocking sensitive info.")).toBeVisible()

  view.rerender(
    <BotPiiPlayground
      value="Release notes are ready."
      onValueChange={vi.fn()}
      onRun={vi.fn()}
      enabledFilterCount={3}
      pending={false}
      result="Release notes are ready."
      triggeredFilters={[]}
    />,
  )
  const verdict = screen.getByTestId("pii-verdict")
  expect(verdict).toHaveAttribute("data-verdict", "allowed")
  expect(verdict).toHaveTextContent("Allowed")
  expect(verdict).toHaveTextContent("no filters matched")
  expect(screen.queryByTestId("pii-blocked-preview")).toBeNull()
  expect(screen.queryByTestId("pii-triggered-filters")).toBeNull()
})

it("supports no-op detector hits and legacy daemons without triggeredFilters", () => {
  const view = render(
    <BotPiiPlayground
      value="secret codeword"
      onValueChange={vi.fn()}
      onRun={vi.fn()}
      pending={false}
      result="secret codeword"
      triggeredFilters={[{ id: "custom.noop", name: "Codewords" }]}
    />,
  )
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(screen.queryByTestId("pii-blocked-preview")).toBeNull()
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Codewords")

  view.rerender(
    <BotPiiPlayground
      value="contact alex@example.com"
      onValueChange={vi.fn()}
      onRun={vi.fn()}
      pending={false}
      result="contact [REDACTED_EMAIL]"
    />,
  )
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(Array.from(view.container.querySelectorAll("mark[data-flagged]")).map(el => el.textContent)).toEqual([EMAIL])

  view.rerender(
    <BotPiiPlayground
      value="hello world"
      onValueChange={vi.fn()}
      onRun={vi.fn()}
      pending={false}
      result="hello world"
    />,
  )
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "allowed")
})

it("explains local transport, enforces UTF-8 byte limit, and loads synthetic sample text", () => {
  const onRun = vi.fn(), onValueChange = vi.fn()
  const view = render(<BotPiiPlayground value={"€".repeat(342)} onValueChange={onValueChange} onRun={onRun} pending={false} />)
  expect(screen.getByText("Checked on your computer — never saved.")).toBeVisible()
  expect(screen.getByRole("alert")).toHaveTextContent("Message is too long — shorten it and try again.")
  expect(screen.getByRole("button", { name: "Run test" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "Run test" }))
  expect(onRun).not.toHaveBeenCalled()

  view.rerender(<BotPiiPlayground value="" onValueChange={onValueChange} onRun={onRun} pending={false} />)
  fireEvent.click(screen.getByTestId("pii-playground-sample"))
  expect(onValueChange).toHaveBeenCalledOnce()
  const filled = onValueChange.mock.calls[0]?.[0] as string
  expect(filled).toContain(EMAIL)
  expect(filled).toContain("555-019-2834")
  expect(filled).not.toContain("[REDACTED_")
})
