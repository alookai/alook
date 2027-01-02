import { setLocale } from "#paraglide/runtime"
import type { ComponentProps } from "react"
import { expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { BotPiiPlayground } from "./bot-pii-playground"

const EMAIL = ["alex", "example.com"].join("@")
const pg = (overrides: Partial<ComponentProps<typeof BotPiiPlayground>> = {}) => (
  <BotPiiPlayground value="" onValueChange={vi.fn()} onRun={vi.fn()} pending={false} {...overrides} />
)

it("handles idle/empty, running, error, and HTML-escaped filter names", () => {
  const onRun = vi.fn(), onValueChange = vi.fn()
  const view = render(pg({ onValueChange, onRun }))
  expect(view.container.querySelector('[data-phase="idle"]')).not.toBeNull()
  expect(screen.getByRole("button", { name: "Run test" })).toBeDisabled()
  expect(screen.getByText("Run a test to see if your filters block this draft.")).toBeVisible()

  fireEvent.change(screen.getByLabelText("Message to test"), { target: { value: "private sample" } })
  expect(onValueChange).toHaveBeenCalledWith("private sample")

  view.rerender(pg({
    value: "Send <script>secret</script> now",
    onValueChange,
    onRun,
    result: "Send <script>secret</script> now",
    triggeredFilters: [{ id: "custom", name: "<b>Custom</b>" }],
  }))
  fireEvent.click(screen.getByRole("button", { name: "Run test" }))
  expect(onRun).toHaveBeenCalledOnce()
  expect(view.container.querySelector("script")).toBeNull()
  expect(view.container.querySelector("b")).toBeNull()
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("<b>Custom</b>")
  expect(screen.getByTestId("pii-verdict").textContent).not.toContain("<script>secret</script>")

  view.rerender(pg({ value: "private sample", onValueChange, onRun, pending: true }))
  expect(view.container.querySelector('[data-phase="running"]')).not.toBeNull()
  expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled()
  expect(screen.getByRole("status")).toHaveTextContent("Checking on your machine")
  expect(screen.queryByTestId("pii-verdict")).toBeNull()

  view.rerender(pg({
    value: "private sample",
    onValueChange,
    onRun,
    error: "Filter “Custom” must return true or false. Disable or update it and try again.",
  }))
  expect(view.container.querySelector('[data-phase="error"]')).not.toBeNull()
  expect(screen.getByRole("alert")).toHaveTextContent("Check failed")
  expect(screen.getByRole("alert")).toHaveTextContent("must return true or false")
  expect(screen.queryByTestId("pii-verdict")).toBeNull()
})

it("shows BLOCKED rubber stamp with matched filter pills and never echoes draft text or redacted markers", () => {
  const value = `Contact Alex at ${EMAIL} or 415-555-0199. Demo token: DEMO_API_TOKEN_PLACEHOLDER_0000.`
  const view = render(pg({
    value,
    result: value,
    triggeredFilters: [
      { id: "builtin.secrets", name: "Keys" },
      { id: "builtin.emails", name: "Email addresses" },
      { id: "builtin.phones", name: "Phone numbers" },
    ],
  }))
  const verdict = screen.getByTestId("pii-verdict")
  expect(verdict).toHaveAttribute("data-verdict", "blocked")
  const stamp = screen.getByRole("img", { name: "Blocked" })
  expect(stamp).toHaveTextContent("Blocked")
  expect(stamp).toHaveClass("uppercase")
  expect(stamp.querySelector("svg")).not.toBeNull()
  expect(verdict).toHaveTextContent("Won't leave your machine")
  expect(verdict.textContent).not.toContain(EMAIL)
  expect(verdict.textContent).not.toContain("415-555-0199")
  expect(verdict.textContent).not.toContain("[REDACTED_")
  expect(view.container.querySelector("mark[data-flagged]")).toBeNull()
  for (const label of ["Keys", "Email addresses", "Phone numbers"]) {
    expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent(label)
  }

  view.rerender(pg({ value, triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }] }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(screen.getByTestId("pii-triggered-filters")).toHaveTextContent("Email addresses")
})

it("shows ALLOWED rubber stamp, 0-enabled idle hint, legacy daemon fallback, byte limit, and sample draft", () => {
  const onRun = vi.fn(), onValueChange = vi.fn()
  const view = render(pg({ enabledFilterCount: 0 }))
  expect(screen.getByText("Turn on a filter to start blocking sensitive info.")).toBeVisible()

  view.rerender(pg({ value: "Release notes are ready.", result: "Release notes are ready.", triggeredFilters: [], enabledFilterCount: 3 }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "allowed")
  const allowedStamp = screen.getByRole("img", { name: "Allowed" })
  expect(allowedStamp).toHaveTextContent("Allowed")
  expect(allowedStamp).toHaveClass("uppercase")
  expect(allowedStamp.querySelector("svg")).not.toBeNull()
  expect(screen.getByTestId("pii-verdict")).toHaveTextContent("No filters matched · ready to send")
  expect(screen.queryByTestId("pii-triggered-filters")).toBeNull()

  view.rerender(pg({ value: `contact ${EMAIL}`, result: "contact [REDACTED_EMAIL]" }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "blocked")
  expect(screen.getByTestId("pii-verdict").textContent).not.toContain("[REDACTED_")

  view.rerender(pg({ value: "hello world", result: "hello world" }))
  expect(screen.getByTestId("pii-verdict")).toHaveAttribute("data-verdict", "allowed")

  view.rerender(pg({ value: "€".repeat(342), onValueChange, onRun }))
  expect(screen.getByText("Checked on your machine — never saved.")).toBeVisible()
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

it("localizes the BLOCKED rubber stamp with dedicated PII copy across all 5 locales", () => {
  const cases = [
    ["en", "Blocked"],
    // cjk-fixture
    ["zh-CN", "已拦截"],
    // cjk-fixture
    ["zh-TW", "已攔截"],
    // cjk-fixture
    ["ja", "ブロック済み"],
    ["ko", "차단됨"],
  ] as const
  // cjk-fixture
  const legacyTaskWaitingOther = "等待他人"
  // cjk-fixture
  const genericTaskWaiting = "等待中"
  try {
    for (const [locale, expected] of cases) {
      setLocale(locale, { reload: false })
      const view = render(pg({
        value: `Contact ${EMAIL}`,
        result: `Contact ${EMAIL}`,
        triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
      }))
      const stamp = screen.getByRole("img", { name: expected })
      expect(stamp).toHaveTextContent(expected)
      expect(stamp.textContent).not.toContain(legacyTaskWaitingOther)
      expect(stamp.textContent).not.toContain(genericTaskWaiting)
      view.unmount()
    }
  } finally {
    setLocale("en", { reload: false })
  }
})
