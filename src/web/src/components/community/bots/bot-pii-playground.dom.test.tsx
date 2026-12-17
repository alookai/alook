import type { ComponentProps } from "react"
import { expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { BotPiiPlayground } from "./bot-pii-playground"

const EMAIL = ["alex", "example.com"].join("@")
const pg = (overrides: Partial<ComponentProps<typeof BotPiiPlayground>> = {}) => (
  <BotPiiPlayground value="" onValueChange={vi.fn()} onRun={vi.fn()} pending={false} {...overrides} />
)
const flaggedTexts = (container: HTMLElement) => Array.from(container.querySelectorAll("mark[data-flagged]")).map(el => el.textContent)

it("runs only nonempty input, escapes HTML, and handles running/error states", () => {
  const onRun = vi.fn(), onValueChange = vi.fn()
  const view = render(pg({ onValueChange, onRun }))
  expect(screen.getByRole("button", { name: "Run test" })).toBeDisabled()
  expect(screen.getByText("Run a test to see if your filters block this draft.")).toBeVisible()

  fireEvent.change(screen.getByLabelText("Message to test"), { target: { value: "private sample" } })
  expect(onValueChange).toHaveBeenCalledWith("private sample")

  view.rerender(pg({ value: "Send <script>secret</script> now", onValueChange, onRun, result: "Send [REDACTED_SECRET] now", triggeredFilters: [{ id: "custom", name: "<b>Custom</b>" }] }))
  fireEvent.click(screen.getByRole("button", { name: "Run test" }))
  expect(onRun).toHaveBeenCalledOnce()
  expect(view.container.querySelector("script")).toBeNull()
  expect(view.container.querySelector("b")).toBeNull()
  expect(screen.getByTestId("pii-blocked-preview")).toHaveTextContent("Send <script>secret</script> now")
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("<b>Custom</b>")

  view.rerender(pg({ value: "private sample", onValueChange, onRun, pending: true }))
  expect(view.container.querySelector('[data-phase="running"]')).not.toBeNull()
  expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled()
  expect(screen.getByRole("status")).toHaveTextContent("Checking on your computer")
  expect(screen.queryByTestId("pii-verdict")).toBeNull()

  view.rerender(pg({ value: "private sample", onValueChange, onRun, error: "Could not run filters. Try again." }))
  expect(view.container.querySelector('[data-phase="error"]')).not.toBeNull()
  expect(screen.getByRole("alert")).toHaveTextContent("Try again")
  expect(screen.queryByTestId("pii-verdict")).toBeNull()
})

it("shows Blocked locally with highlighted original spans and zero fake [REDACTED_*] output", () => {
  const value = `Contact Alex at ${EMAIL} or 415-555-0199. Token: DEMO_API_TOKEN_PLACEHOLDER_0000.`
  const view = render(pg({
    value,
    result: "Contact Alex at [REDACTED_EMAIL] or [REDACTED_PHONE]. Token: [REDACTED_SECRET].",
    triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }, { id: "builtin.phones", name: "Phone numbers" }, { id: "builtin.secrets", name: "Keys" }],
  }))
  const verdict = screen.getByTestId("pii-verdict")
  expect(verdict).toHaveAttribute("data-verdict", "blocked")
  expect(verdict).toHaveTextContent("Blocked locally")
  expect(verdict).toHaveTextContent("won’t send")
  expect(verdict.textContent).not.toContain("[REDACTED_")
  expect(verdict.textContent).not.toContain("[EMAIL]")
  expect(flaggedTexts(view.container)).toEqual([EMAIL, "415-555-0199", "DEMO_API_TOKEN_PLACEHOLDER_0000"])
  expect(view.container.querySelectorAll("mark[data-flagged]")[1]?.closest(".whitespace-nowrap")).toHaveTextContent("415-555-0199.")
  expect(screen.getByTestId("pii-blocked-preview")).toHaveTextContent(value)
  for (const label of ["Email addresses", "Phone numbers", "Keys"]) expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent(label)
})

it("keeps spaced phone numbers and space-separated card numbers contiguous without splitting spaces", () => {
  const view = render(pg({ value: "Call +1 415 555 2671 or +1 415 555 0199 now", result: "Call [REDACTED_PHONE] or [REDACTED_PHONE] now", triggeredFilters: [{ id: "builtin.phones", name: "Phone numbers" }] }))
  expect(flaggedTexts(view.container)).toEqual(["+1 415 555 2671", "+1 415 555 0199"])

  view.rerender(pg({ value: "Cards: 4532 0151 1283 0366 and 5425 2334 3010 9903", result: "Cards: [REDACTED_BANK_CARD] and [REDACTED_BANK_CARD]", triggeredFilters: [{ id: "builtin.bank-cards", name: "Bank cards" }] }))
  expect(flaggedTexts(view.container)).toEqual(["4532 0151 1283 0366", "5425 2334 3010 9903"])

  view.rerender(pg({ value: "4532015112830366 5425233430109903", result: "[REDACTED_BANK_CARD] [REDACTED_BANK_CARD]", triggeredFilters: [{ id: "builtin.bank-cards", name: "Bank cards" }] }))
  expect(flaggedTexts(view.container)).toEqual(["4532015112830366", "5425233430109903"])
})

it("falls back to matched pills on LCS cell overflow and keeps full-redaction highlights", () => {
  const cjk = "\u4e2d".repeat(280)
  const view = render(pg({ value: `${EMAIL} ${cjk} ${EMAIL}`, result: `[REDACTED_EMAIL] ${cjk} [REDACTED_EMAIL]`, triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }] }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(screen.getByTestId("pii-verdict")).toHaveTextContent("Blocked locally")
  expect(screen.queryByTestId("pii-blocked-preview")).toBeNull()
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Email addresses")

  view.rerender(pg({ value: "secret", result: "", triggeredFilters: [{ id: "custom", name: "Custom" }] }))
  expect(flaggedTexts(view.container)).toEqual(["secret"])
})

it("avoids nowrap on long API keys and preserves newlines in multiline PEM keys", () => {
  const longKey = `DEMO_API_KEY_${"A".repeat(36)}`
  const view = render(pg({ value: `Key: ${longKey}.`, result: "Key: [REDACTED_API_KEY].", triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }] }))
  const keyMark = view.container.querySelector("mark[data-flagged]")
  expect(keyMark?.textContent).toBe(longKey)
  expect(keyMark?.closest(".whitespace-nowrap")).toBeNull()
  expect(screen.getByTestId("pii-blocked-preview")).toHaveTextContent(`Key: ${longKey}.`)

  const pem = "-----BEGIN PRIVATE KEY-----\nMIIE_DEMO_LINE_1\n-----END PRIVATE KEY-----"
  view.rerender(pg({ value: `Cert:\n${pem}.`, result: "Cert:\n[REDACTED_PRIVATE_KEY].", triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }] }))
  const pemMark = view.container.querySelector("mark[data-flagged]")
  expect(pemMark?.textContent).toBe(pem)
  expect(pemMark?.closest(".whitespace-nowrap")).toBeNull()
  expect(screen.getByTestId("pii-blocked-preview").textContent).toBe(`Cert:\n${pem}.`)
})

it("shows Allowed, 0-enabled idle prompt, no-op hits, legacy daemons, byte limit, and sample text", () => {
  const onRun = vi.fn(), onValueChange = vi.fn()
  const view = render(pg({ enabledFilterCount: 0 }))
  expect(screen.getByText("Turn on a filter to start blocking sensitive info.")).toBeVisible()

  view.rerender(pg({ value: "Release notes are ready.", result: "Release notes are ready.", triggeredFilters: [], enabledFilterCount: 3 }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "allowed")
  expect(screen.getByTestId("pii-verdict")).toHaveTextContent("no filters matched")
  expect(screen.queryByTestId("pii-blocked-preview")).toBeNull()
  expect(screen.queryByTestId("pii-triggered-filters")).toBeNull()

  view.rerender(pg({ value: "secret codeword", result: "secret codeword", triggeredFilters: [{ id: "custom.noop", name: "Codewords" }] }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(screen.queryByTestId("pii-blocked-preview")).toBeNull()
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Codewords")

  view.rerender(pg({ value: `contact ${EMAIL}`, result: "contact [REDACTED_EMAIL]" }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(flaggedTexts(view.container)).toEqual([EMAIL])

  view.rerender(pg({ value: "hello world", result: "hello world" }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "allowed")

  view.rerender(pg({ value: "€".repeat(342), onValueChange, onRun }))
  expect(screen.getByText("Checked on your computer — never saved.")).toBeVisible()
  expect(screen.getByRole("alert")).toHaveTextContent("Message is too long — shorten it and try again.")
  expect(screen.getByRole("button", { name: "Run test" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "Run test" }))
  expect(onRun).not.toHaveBeenCalled()

  view.rerender(pg({ onValueChange, onRun }))
  fireEvent.click(screen.getByTestId("pii-playground-sample"))
  expect(onValueChange).toHaveBeenCalledOnce()
  const filled = onValueChange.mock.calls[0]?.[0] as string
  expect(filled).toContain(EMAIL)
  expect(filled).toContain("415-555-0199")
  expect(filled).not.toContain("[REDACTED_")
})
