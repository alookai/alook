import React, { useState } from "react"
import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, render, within } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import {
  formatEmailOutboundPolicyLabel,
  formatEmailReadScopeLabel,
  validateEmailCredentials,
} from "./bot-email-trigger-fields"
import {
  BotWebhookFilterBadges,
  BotWebhookFilterFields,
  createWebhookFilterDraft,
  isCoalesceDraftDirty,
  isPayloadFilterDraftDirty,
  isWebhookFilterDraftDirty,
  serializeWebhookFilterDraft,
  type WebhookFilterDraft,
} from "./bot-webhook-filter-fields"

function Harness({ initial }: { initial?: WebhookFilterDraft }) {
  const [eventFilterText, setEventFilterText] = useState("")
  const [draft, setDraft] = useState<WebhookFilterDraft>(() => initial ?? createWebhookFilterDraft())
  return (
    <BotWebhookFilterFields
      provider="github"
      eventFilterText={eventFilterText}
      onEventFilterChange={setEventFilterText}
      draft={draft}
      onChange={setDraft}
      disabled={false}
    />
  )
}

describe("BotWebhookFilterFields", () => {
  it("adds and removes rules up to the 16-rule limit and switches match mode", () => {
    const view = render(<Harness />)
    const addBtn = view.getByTestId(tid.botWebhookPayloadFilterAdd)
    expect(view.queryByTestId(tid.botWebhookPayloadFilterMatch("all"))).toBeNull()

    for (let i = 0; i < 16; i += 1) {
      fireEvent.click(addBtn)
    }
    expect(addBtn).toBeDisabled()
    expect(view.getByText("Limit reached (16/16)")).toBeInTheDocument()
    expect(view.getByText("16 / 16")).toBeInTheDocument()

    const anyTab = view.getByTestId(tid.botWebhookPayloadFilterMatch("any"))
    fireEvent.click(anyTab)
    expect(anyTab).toHaveAttribute("aria-selected", "true")

    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterRemove(0)))
    expect(addBtn).toBeEnabled()
    expect(view.getByText("15 / 16")).toBeInTheDocument()
  })

  it("shows inline validation errors for forbidden path segments, excessive depth, and invalid cooldown", () => {
    const view = render(<Harness />)
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterAdd))
    expect(view.getByText("Field name")).toBeInTheDocument()
    const pathInput = view.getByTestId(tid.botWebhookPayloadFilterPath(0))

    fireEvent.change(pathInput, { target: { value: "workflow.__proto__.name" } })
    expect(view.getByRole("alert")).toHaveTextContent(/forbidden/i)
    expect(pathInput).toHaveAttribute("aria-invalid", "true")

    fireEvent.change(pathInput, { target: { value: "a.b.c.d.e.f.g.h.i" } })
    expect(view.getByRole("alert")).toHaveTextContent(/8 segments/i)

    fireEvent.change(pathInput, { target: { value: "workflow_run.name" } })
    expect(view.queryByRole("alert")).toBeNull()

    const windowInput = view.getByTestId(tid.botWebhookCoalesceWindow)
    const keyPathInput = view.getByTestId(tid.botWebhookCoalesceKeyPath)

    fireEvent.change(keyPathInput, { target: { value: "data.issue.id" } })
    expect(view.getByRole("alert")).toHaveTextContent("Set 10–3600s cooldown")

    fireEvent.change(windowInput, { target: { value: "5" } })
    expect(view.getByRole("alert")).toHaveTextContent("Cooldown must be 10–3600 seconds")

    fireEvent.change(windowInput, { target: { value: "3601" } })
    expect(view.getByRole("alert")).toHaveTextContent("Cooldown must be 10–3600 seconds")

    fireEvent.change(windowInput, { target: { value: "60" } })
    expect(view.queryByRole("alert")).toBeNull()

    fireEvent.change(keyPathInput, { target: { value: "data.constructor.id" } })
    expect(view.getByRole("alert")).toHaveTextContent(/forbidden/i)
  })

  it("renders operator-tailored inputs and serializes all 6 operators and coalesce settings", () => {
    const initial = createWebhookFilterDraft({
      payloadFilter: {
        match: "any",
        rules: [
          { path: "a.eq", op: "eq", value: "prod" },
          { path: "a.neq", op: "neq", value: "Cache Cleanup" },
          { path: "a.in", op: "in", value: ["failure", "timed_out"] },
          { path: "a.not_in", op: "not_in", value: ["staging"] },
          { path: "a.contains", op: "contains", value: "main" },
          { path: "a.exists", op: "exists", value: false },
        ],
      },
      coalesce: { windowSec: 90, keyPath: "data.issue.id" },
    })

    const view = render(<Harness initial={initial} />)
    expect(view.getByTestId(tid.botWebhookPayloadFilterValue(0))).toHaveValue("prod")
    expect(view.getByTestId(tid.botWebhookPayloadFilterValue(1))).toHaveValue("Cache Cleanup")
    expect(view.getByTestId(tid.botWebhookPayloadFilterValue(2))).toHaveValue("failure, timed_out")
    expect(view.getByTestId(tid.botWebhookPayloadFilterValue(3))).toHaveValue("staging")
    expect(view.getByTestId(tid.botWebhookPayloadFilterValue(4))).toHaveValue("main")
    expect(view.getByTestId(tid.botWebhookPayloadFilterValue(5))).toHaveTextContent("Missing")

    // Test comma + newline parsing on in/not_in and full roundtrip serialization
    const modified: WebhookFilterDraft = {
      ...initial,
      payloadRules: initial.payloadRules.map((rule, idx) =>
        idx === 2 ? { ...rule, value: "failure,\n timed_out , cancelled" } : rule,
      ),
    }
    expect(isPayloadFilterDraftDirty(modified, initial)).toBe(true)
    expect(isCoalesceDraftDirty(modified, initial)).toBe(false)
    expect(isWebhookFilterDraftDirty(modified, initial)).toBe(true)

    const serialized = serializeWebhookFilterDraft(modified)
    expect(serialized).toEqual({
      ok: true,
      payloadFilter: {
        match: "any",
        rules: [
          { path: "a.eq", op: "eq", value: "prod" },
          { path: "a.neq", op: "neq", value: "Cache Cleanup" },
          { path: "a.in", op: "in", value: ["failure", "timed_out", "cancelled"] },
          { path: "a.not_in", op: "not_in", value: ["staging"] },
          { path: "a.contains", op: "contains", value: "main" },
          { path: "a.exists", op: "exists", value: false },
        ],
      },
      coalesce: { windowSec: 90, keyPath: "data.issue.id" },
    })
  })

  it("rejects empty values, invalid paths, and out-of-range cooldowns on serialize", () => {
    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [{ id: "r1", path: "a.__proto__", op: "eq", value: "x", existsValue: true }],
        coalesceWindowSec: "",
        coalesceKeyPath: "",
      }),
    ).toEqual({ ok: false, error: expect.stringMatching(/forbidden/i) })

    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [{ id: "r1", path: "a.b", op: "in", value: " , \n ", existsValue: true }],
        coalesceWindowSec: "",
        coalesceKeyPath: "",
      }),
    ).toEqual({ ok: false, error: "Rule 1: Enter at least one value." })

    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [],
        coalesceWindowSec: "",
        coalesceKeyPath: "data.id",
      }),
    ).toEqual({ ok: false, error: expect.stringMatching(/10–3600s/) })

    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [],
        coalesceWindowSec: "12.5",
        coalesceKeyPath: "",
      }),
    ).toEqual({ ok: false, error: expect.stringMatching(/whole number/i) })

    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [],
        coalesceWindowSec: "60",
        coalesceKeyPath: "data.__proto__.id",
      }),
    ).toEqual({ ok: false, error: expect.stringMatching(/^Group by field: .*forbidden/i) })

    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [],
        coalesceWindowSec: "60",
        coalesceKeyPath: "",
      }),
    ).toEqual({ ok: true, payloadFilter: null, coalesce: { windowSec: 60, keyPath: null } })
  })

  it("renders webhook filter badges for non-IM triggers only", () => {
    const view = render(
      <>
        <BotWebhookFilterBadges
          webhook={{
            id: "wh_1",
            category: "webhook",
            eventFilter: ["issue.created"],
            payloadFilter: {
              match: "all",
              rules: [
                { path: "a", op: "eq", value: "1" },
                { path: "b", op: "exists", value: true },
              ],
            },
            coalesce: { windowSec: 60, keyPath: null },
          }}
        />
        <BotWebhookFilterBadges
          webhook={{
            id: "im_1",
            category: "im",
            eventFilter: ["ignored"],
            payloadFilter: { match: "all", rules: [{ path: "a", op: "eq", value: "1" }] },
            coalesce: { windowSec: 60, keyPath: null },
          }}
        />
      </>,
    )

    const badges = view.getByTestId(tid.botWebhookEventFilters("wh_1"))
    expect(within(badges).getByText("issue.created")).toBeInTheDocument()
    expect(within(badges).getByText("2 match rules")).toBeInTheDocument()
    expect(within(badges).getByText("60s cooldown")).toBeInTheDocument()
    expect(view.queryByTestId(tid.botWebhookEventFilters("im_1"))).toBeNull()
  })

  it("ignores match mode difference when both drafts have 0 rules and skips untouched sections during partial serialization", () => {
    const empty = createWebhookFilterDraft()
    expect(isPayloadFilterDraftDirty({ ...empty, payloadMatch: "any" }, empty)).toBe(false)
    expect(isWebhookFilterDraftDirty({ ...empty, payloadMatch: "any" }, empty)).toBe(false)

    // UI flow: add rule -> toggle to Any rule -> remove back to 0 rules reports clean
    function TrackingHarness() {
      const [eventFilterText, setEventFilterText] = useState("")
      const [draft, setDraft] = useState<WebhookFilterDraft>(empty)
      return (
        <>
          <output data-testid="payload-dirty">
            {String(isPayloadFilterDraftDirty(draft, empty))}
          </output>
          <BotWebhookFilterFields
            provider="github"
            eventFilterText={eventFilterText}
            onEventFilterChange={setEventFilterText}
            draft={draft}
            onChange={setDraft}
            disabled={false}
          />
        </>
      )
    }
    const view = render(<TrackingHarness />)
    expect(view.getByTestId("payload-dirty")).toHaveTextContent("false")
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterAdd))
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterMatch("any")))
    expect(view.getByTestId("payload-dirty")).toHaveTextContent("true")
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterRemove(0)))
    expect(view.getByTestId("payload-dirty")).toHaveTextContent("false")

    // Untouched CLI empty-string eq/neq rule is skipped when validatePayload is false
    const cliEmptyRuleDraft = createWebhookFilterDraft({
      payloadFilter: { match: "all", rules: [{ path: "release.body", op: "neq", value: "" }] },
      coalesce: { windowSec: 60, keyPath: null },
    })
    expect(
      serializeWebhookFilterDraft(cliEmptyRuleDraft, { validatePayload: false, validateCoalesce: true }),
    ).toEqual({
      ok: true,
      payloadFilter: null,
      coalesce: { windowSec: 60, keyPath: null },
    })
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes generic event hint, blank contains rule error, and email trigger helpers", () => {
    setLocale("zh-CN", { reload: false })
    const genericView = render(
      <BotWebhookFilterFields
        provider="generic"
        eventFilterText=""
        onEventFilterChange={() => {}}
        draft={createWebhookFilterDraft()}
        onChange={() => {}}
        disabled={false}
      />,
    )
    expect(genericView.getByText(m.community_bots_webhook_events_default_hint())).toBeInTheDocument()
    genericView.unmount()

    expect(
      serializeWebhookFilterDraft({
        payloadMatch: "all",
        payloadRules: [{ id: "r1", path: "a.b", op: "contains", value: "   ", existsValue: true }],
        coalesceWindowSec: "",
        coalesceKeyPath: "",
      }),
    ).toEqual({
      ok: false,
      error: m.community_bots_webhook_err_rule_value_required({ index: 1 }),
    })

    // Exceeds BotWebhookPayloadFilterSchema max-rules cap (16) -> triggers schema error path
    const tooManyRules = Array.from({ length: 17 }, (_, i) => ({
      id: `r${i}`,
      path: `a.k${i}`,
      op: "eq" as const,
      value: "v",
      existsValue: true,
    }))
    const payloadSchemaFail = serializeWebhookFilterDraft({
      payloadMatch: "all",
      payloadRules: tooManyRules,
      coalesceWindowSec: "",
      coalesceKeyPath: "",
    })
    expect(payloadSchemaFail.ok).toBe(false)

    // Coalesce window out of schema range (numeric string that passes whole-number but fails range)
    const coalesceRangeFail = serializeWebhookFilterDraft({
      payloadMatch: "all",
      payloadRules: [],
      coalesceWindowSec: "5",
      coalesceKeyPath: "",
    })
    expect(coalesceRangeFail.ok).toBe(false)

    expect(formatEmailOutboundPolicyLabel("auto_send")).toBe(
      m.community_bots_email_outbound_auto_label(),
    )
    expect(formatEmailReadScopeLabel("folder")).toBe(
      m.community_bots_email_trigger_scope_entire_folder(),
    )
    expect(validateEmailCredentials("not-an-email", "abcd efgh ijkl mnop")).toEqual({
      ok: false,
      error: m.community_bots_email_trigger_err_invalid_gmail(),
    })
    expect(validateEmailCredentials("ops@gmail.com", "short")).toEqual({
      ok: false,
      error: m.community_bots_email_trigger_err_password_length(),
    })
  })
})
