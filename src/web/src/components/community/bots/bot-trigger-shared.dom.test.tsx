import React from "react"
import { describe, expect, it, vi } from "vitest"
import type { BotWebhookDelivery } from "@alook/shared"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { EmailAccountCredentialInputs } from "./bot-email-trigger-fields"
import {
  CopyableWellField,
  DisclosureToggle,
  ExternalSecretSaveForm,
  ImPairingCodeWell,
  ImProviderCredentialFields,
  TriggerProposalFilterDetails,
} from "./bot-trigger-shared"
import {
  BotTriggerHistoryList,
  BotTriggersListPanel,
  formatDeliveryError,
  type BotTriggerDisplayItem,
} from "./bot-triggers-list-panel"

vi.mock("@/hooks/community/use-community-view-source", () => ({
  useCommunityViewSource: () => ({
    signal: new AbortController().signal,
    capture: () => () => {},
    tryCapture: () => () => {},
  }),
}))

describe("CopyableWellField", () => {
  it("selects on focus, copies cleanly, and shows fallback notice when clipboard fails", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"))
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    const ui = render(
      <CopyableWellField
        id="well-test"
        label="Trigger link"
        value="https://alook.test/api/webhooks/bot/bwh_123"
        testId="well-input"
        compact
      />,
    )
    const input = ui.getByTestId("well-input") as HTMLInputElement
    const selectSpy = vi.spyOn(input, "select")
    fireEvent.focus(input)
    expect(selectSpy).toHaveBeenCalledOnce()

    const copyBtn = ui.getByRole("button", { name: /Copy Trigger link/i })
    fireEvent.click(copyBtn)
    await waitFor(() => expect(ui.getByText("Copied")).toBeInTheDocument())

    ui.rerender(
      <CopyableWellField
        id="well-test-2"
        label="Security key"
        value="whsec_test_999"
        testId="well-input"
      />,
    )
    fireEvent.click(ui.getByRole("button", { name: /Copy Security key/i }))
    await waitFor(() => expect(ui.getByRole("status")).toBeInTheDocument())
    ui.unmount()
  })
})

describe("ImPairingCodeWell", () => {
  it("opens Telegram pairing link via Tauri opener in native clients", () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window, "__TAURI__", {
      value: { opener: { openUrl } },
      configurable: true,
      writable: true,
    })
    try {
      const ui = render(
        <ImPairingCodeWell
          sourceKey="tg-pair"
          provider="telegram"
          code="123456"
          botUsername="@alook_helper_bot"
          refreshing={false}
          refreshError={null}
          onRefresh={vi.fn()}
          codeTestId="pair-code"
          refreshTestId="pair-refresh"
        />,
      )
      const link = ui.getByRole("link", { name: "Open @alook_helper_bot" }) as HTMLAnchorElement
      expect(link).toHaveAttribute("rel", "noopener noreferrer")
      const click = new MouseEvent("click", { bubbles: true, cancelable: true })
      link.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://t.me/alook_helper_bot?start=123456")
    } finally {
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    }
  })
})

describe("BotTriggersListPanel mobile readability", () => {
  const sampleItem = (id: string, category: "im" | "email" | "webhook"): BotTriggerDisplayItem => ({
    id,
    name: `${category} trigger`,
    category,
    provider: category === "email" ? "gmail" : category === "im" ? "telegram" : "github",
    transport: "cloud_webhook",
    enabled: true,
    connectionStatus: "connected",
    allowedSenders: [],
    requireMentionInGroups: true,
    lastTriggeredAt: null,
    machineName: "Studio Mac",
  })

  it("fits category tabs cleanly on mobile and stacks description above CTA", () => {
    const ui = render(
      <BotTriggersListPanel
        botName="Maia"
        activeTab="email"
        imTriggers={[sampleItem("t1", "im")]}
        emailTriggers={[sampleItem("t2", "email")]}
        webhookTriggers={[sampleItem("t3", "webhook")]}
      />,
    )
    const tablist = ui.getByRole("tablist", { name: "Trigger categories" })
    expect(tablist.parentElement?.className).toContain("scroll-fade-x")
    expect(tablist.parentElement?.className).toContain("-my-2")
    expect(tablist.parentElement?.className).toContain("py-2")
    expect(tablist.className).not.toContain("min-w-full")
    expect(tablist.className).toContain("w-max")
    for (const tab of ui.getAllByRole("tab")) {
      expect(tab.className).toContain("shrink-0")
      expect(tab.className).toContain("whitespace-nowrap")
    }
    const cta = ui.getByRole("button", { name: "Connect email" })
    expect(cta.parentElement?.className).toContain("flex-col")
    expect(cta.parentElement?.className).toContain("sm:flex-row")

    const heading = ui.getByRole("heading", { level: 3, name: "email trigger" })
    expect(heading.parentElement?.querySelector("svg")).not.toBeNull()
    ui.unmount()
  })

  it("groups BotTriggerHistoryList delivery rows into source and status chunks without inner dividers", () => {
    const onAllowSender = vi.fn()
    const webhook: BotTriggerDisplayItem = {
      ...sampleItem("im-1", "im"),
      allowedSenders: ["sender_allowed"],
    }
    const deliveries: BotWebhookDelivery[] = [
      {
        id: "del-ok",
        webhookId: "im-1",
        externalDeliveryId: null,
        direction: "inbound",
        senderId: "u1",
        senderLabel: "Alex",
        chatLabel: "Ops",
        status: "dispatched",
        eventType: "message",
        summary: "Deployment green",
        lastError: null,
        dispatchedAt: "2026-12-28T01:00:02.000Z",
        createdAt: "2026-12-28T01:00:00.000Z",
      },
      {
        id: "del-ok-warn",
        webhookId: "im-1",
        externalDeliveryId: null,
        direction: "inbound",
        senderId: "u2",
        senderLabel: "Casey",
        chatLabel: "Ops",
        status: "dispatched",
        eventType: "message",
        summary: "Delivered after retry",
        lastError: "Retry succeeded after transient 502",
        dispatchedAt: "2026-12-28T01:02:02.000Z",
        createdAt: "2026-12-28T01:02:00.000Z",
      },
      {
        id: "del-err",
        webhookId: "im-1",
        externalDeliveryId: null,
        direction: "inbound",
        senderId: null,
        senderLabel: null,
        chatLabel: null,
        status: "failed",
        eventType: "message",
        summary: "Hook timed out",
        lastError: "Upstream 504 gateway timeout",
        dispatchedAt: null,
        createdAt: "2026-12-28T01:05:00.000Z",
      },
      {
        id: "del-blocked",
        webhookId: "im-1",
        externalDeliveryId: null,
        direction: "inbound",
        senderId: "sender_new",
        senderLabel: "Taylor",
        chatLabel: "DM",
        status: "blocked",
        eventType: "message",
        summary: "Can you check status?",
        lastError: null,
        dispatchedAt: null,
        createdAt: "2026-12-28T01:10:00.000Z",
      },
      {
        id: "del-allowed",
        webhookId: "im-1",
        externalDeliveryId: null,
        direction: "inbound",
        senderId: "sender_allowed",
        senderLabel: "Jordan",
        chatLabel: "DM",
        status: "blocked",
        eventType: "message",
        summary: "Follow-up ping",
        lastError: null,
        dispatchedAt: null,
        createdAt: "2026-12-28T01:12:00.000Z",
      },
    ]

    const ui = render(
      <BotTriggerHistoryList
        webhook={webhook}
        deliveries={deliveries}
        isLoading={false}
        isError={false}
        isRefreshing={false}
        allowingSenderKey={null}
        onAllowSender={onAllowSender}
      />,
    )

    const list = ui.container.querySelector("ul")!
    expect(list.className).toContain("gap-4")
    expect(list.className).not.toContain("divide-y")

    const okRow = ui.getByTestId(tid.botWebhookDeliveryRow("del-ok"))
    expect(okRow.children).toHaveLength(1)
    expect(okRow.querySelectorAll(".rounded-full")).toHaveLength(1)
    expect(okRow).toHaveTextContent("Ops · Alex")
    expect(okRow).toHaveTextContent("Deployment green")

    const okWarnRow = ui.getByTestId(tid.botWebhookDeliveryRow("del-ok-warn"))
    expect(okWarnRow.children).toHaveLength(2)
    expect(okWarnRow.querySelectorAll(".rounded-full")).toHaveLength(1)
    expect(okWarnRow.children[0]!.querySelectorAll(".rounded-full")).toHaveLength(1)
    expect(okWarnRow).toHaveTextContent(
      "Couldn't deliver this event. Check the connection and try again.",
    )

    const errRow = ui.getByTestId(tid.botWebhookDeliveryRow("del-err"))
    expect(errRow.children).toHaveLength(2)
    expect(errRow.querySelectorAll(".rounded-full")).toHaveLength(1)
    expect(errRow).toHaveTextContent(
      "Couldn't deliver this event. Check the connection and try again.",
    )

    const blockedRow = ui.getByTestId(tid.botWebhookDeliveryRow("del-blocked"))
    expect(blockedRow.children).toHaveLength(2)
    expect(blockedRow.querySelectorAll(".rounded-full")).toHaveLength(1)
    fireEvent.click(ui.getByTestId(tid.botImAllowSender("del-blocked")))
    expect(onAllowSender).toHaveBeenCalledWith(webhook, "sender_new")

    const allowedRow = ui.getByTestId(tid.botWebhookDeliveryRow("del-allowed"))
    expect(allowedRow.querySelectorAll(".rounded-full")).toHaveLength(1)
    expect(allowedRow).toHaveTextContent("Allowed")

    ui.rerender(
      <BotTriggerHistoryList
        webhook={webhook}
        deliveries={deliveries}
        isLoading={false}
        isError={false}
        isRefreshing={false}
        allowingSenderKey="im-1:sender_new"
        onAllowSender={onAllowSender}
      />,
    )
    expect(ui.getByTestId(tid.botImAllowSender("del-blocked"))).toHaveTextContent("Allowing…")
    ui.unmount()
  })

  it("renders EmailAccountCredentialInputs privacy notice with flush-left inline icon", () => {
    const ui = render(
      <EmailAccountCredentialInputs
        accountEmail="ops@gmail.com"
        appPassword="abcd efgh ijkl mnop"
        onAccountEmailChange={vi.fn()}
        onAppPasswordChange={vi.fn()}
        isEdit={false}
        alreadyConnected={false}
        disabled={false}
      />,
    )
    const note = ui.getByText(/Stored only on your machine/i)
    expect(note.tagName).toBe("P")
    expect(note.className).not.toMatch(/\bflex\b/)
    expect(note.querySelector("svg")?.getAttribute("class")).toContain("inline-block")
    ui.unmount()
  })

  it("hides unknown delivery error codes and raw daemonLastError behind plain guidance", () => {
    expect(formatDeliveryError("unmapped_internal_code")).toBe(
      "Couldn't deliver this event. Check the connection and try again.",
    )
    expect(formatDeliveryError("toString")).toBe(
      "Couldn't deliver this event. Check the connection and try again.",
    )
    expect(formatDeliveryError("constructor")).toBe(
      "Couldn't deliver this event. Check the connection and try again.",
    )
    expect(formatDeliveryError("invalid_credentials")).toBe(
      "Sign-in failed — update your connection details to reconnect",
    )
    const ui = render(
      <BotTriggersListPanel
        botName="Maia"
        activeTab="webhook"
        imTriggers={[]}
        emailTriggers={[]}
        webhookTriggers={[
          {
            ...sampleItem("t-err", "webhook"),
            connectionStatus: "error",
            daemonLastError: "ECONNREFUSED 127.0.0.1:9999",
          },
        ]}
      />,
    )
    expect(ui.getByText("Connection error — edit or reconnect to fix it.")).toBeInTheDocument()
    expect(ui.queryByText(/ECONNREFUSED/)).toBeNull()
  })

  it("shows plain fallback error when ExternalSecretSaveForm save rejects without message", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error(""))
    const ui = render(
      <ExternalSecretSaveForm
        id="ext-sec-err"
        provider="stripe"
        value="whsec_live_1234567890"
        onChange={vi.fn()}
        saving={false}
        saved={false}
        onSave={onSave}
        inputTestId="ext-sec-input"
        saveTestId="ext-sec-save"
      />,
    )
    fireEvent.click(ui.getByTestId("ext-sec-save"))
    await waitFor(() =>
      expect(ui.getByRole("alert")).toHaveTextContent(
        "Could not save security key. Try again.",
      ),
    )
  })

  it("wraps long DisclosureToggle labels inside card bounds with top-aligned chevron", () => {
    const onToggle = vi.fn()
    const ui = render(
      <DisclosureToggle
        open={false}
        onToggle={onToggle}
        label="What happens when you approve this trigger proposal?"
      />,
    )
    const btn = ui.getByRole("button", {
      name: "What happens when you approve this trigger proposal?",
    })
    expect(btn).toHaveAttribute("aria-expanded", "false")
    expect(btn).toHaveClass(
      "max-w-full",
      "whitespace-normal",
      "text-left",
      "items-start",
      "leading-snug",
    )
    expect(btn.querySelector("svg")).toHaveClass("mt-0.5")
    fireEvent.click(btn)
    expect(onToggle).toHaveBeenCalledOnce()
    ui.unmount()
  })

  it("renders update clear-filter states in TriggerProposalFilterDetails", () => {
    const ui = render(
      <TriggerProposalFilterDetails
        mode="update"
        eventFilter={null}
        payloadFilter={null}
        coalesce={null}
      />,
    )
    expect(ui.getByText("Event filter")).toBeInTheDocument()
    expect(ui.getByText("Clear filter (accept all events)")).toBeInTheDocument()
    expect(ui.getByText("Clear match rules")).toBeInTheDocument()
    expect(ui.getByText("Limit duplicate alerts")).toBeInTheDocument()
    ui.unmount()
  })

  it("renders loading skeleton status for BotTriggerHistoryList", () => {
    const ui = render(
      <BotTriggerHistoryList
        webhook={sampleItem("im-loading", "im")}
        deliveries={[]}
        isLoading={true}
        isError={false}
        isRefreshing={false}
      />,
    )
    expect(ui.getByRole("status", { name: "Loading trigger history" })).toBeInTheDocument()
    ui.unmount()
  })

  it("renders expired pairing copy, match-mode headers, and provider credential labels across modes", () => {
    const expired = render(
      <ImPairingCodeWell
        sourceKey="tg-exp"
        provider="telegram"
        code={null}
        isExpired={true}
        botUsername="@alook_helper_bot"
        refreshing={false}
        refreshError={null}
        onRefresh={vi.fn()}
        codeTestId="pair-code"
        refreshTestId="pair-refresh"
      />,
    )
    expect(
      expired.getByText("This pairing code expired. Generate a fresh 6-digit code to finish verifying."),
    ).toBeInTheDocument()
    expired.unmount()

    const anyRules = render(
      <TriggerProposalFilterDetails
        mode="create"
        payloadFilter={{ match: "any", rules: [{ path: "action", op: "eq", value: "opened" }] }}
      />,
    )
    expect(anyRules.getByText("Match rules · Any")).toBeInTheDocument()
    anyRules.rerender(
      <TriggerProposalFilterDetails
        mode="create"
        payloadFilter={{ match: "all", rules: [{ path: "action", op: "eq", value: "opened" }] }}
      />,
    )
    expect(anyRules.getByText("Match rules · All")).toBeInTheDocument()
    anyRules.unmount()

    const testIds = {
      botToken: "tok",
      signingSecret: "sig",
      feishuAppId: "fid",
      feishuAppSecret: "fsec",
      feishuVerificationToken: "fver",
      feishuEncryptKey: "fenc",
    }
    const values = {
      botToken: "",
      signingSecret: "",
      feishuAppId: "",
      feishuAppSecret: "",
      feishuVerificationToken: "",
      feishuEncryptKey: "",
    }
    const creds = render(
      <ImProviderCredentialFields
        provider="telegram"
        mode="card"
        isEdit={false}
        disabled={false}
        idPrefix="t1"
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("Bot Token")).toBeInTheDocument()
    creds.rerender(
      <ImProviderCredentialFields
        provider="telegram"
        mode="card"
        isEdit={true}
        disabled={false}
        idPrefix="t1"
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("New Bot Token")).toBeInTheDocument()
    creds.rerender(
      <ImProviderCredentialFields
        provider="telegram"
        mode="sheet"
        isEdit={true}
        disabled={false}
        idPrefix="t1"
        hasOutboundCredentials={true}
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("Replace Bot Token (optional)")).toHaveAttribute(
      "placeholder",
      "Leave blank to keep current token",
    )
    creds.rerender(
      <ImProviderCredentialFields
        provider="feishu"
        mode="card"
        isEdit={false}
        disabled={false}
        idPrefix="f1"
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("App Secret")).toBeInTheDocument()
    creds.rerender(
      <ImProviderCredentialFields
        provider="feishu"
        mode="card"
        isEdit={true}
        disabled={false}
        idPrefix="f1"
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("App ID (optional)")).toBeInTheDocument()
    expect(creds.getByLabelText("New App Secret (optional)")).toBeInTheDocument()
    creds.rerender(
      <ImProviderCredentialFields
        provider="feishu"
        mode="sheet"
        isEdit={true}
        disabled={false}
        idPrefix="f1"
        hasOutboundCredentials={true}
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("Replace App Secret (optional)")).toHaveAttribute(
      "placeholder",
      "Leave blank to keep current secret",
    )
    creds.rerender(
      <ImProviderCredentialFields
        provider="slack"
        mode="card"
        isEdit={false}
        disabled={false}
        idPrefix="s1"
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("Signing Secret")).toBeInTheDocument()
    expect(creds.getByLabelText("Bot User OAuth Token (xoxb-...)")).toBeInTheDocument()
    creds.rerender(
      <ImProviderCredentialFields
        provider="slack"
        mode="card"
        isEdit={true}
        disabled={false}
        idPrefix="s1"
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("New Signing Secret (optional)")).toBeInTheDocument()
    expect(creds.getByLabelText("New Bot Token (xoxb-..., optional)")).toBeInTheDocument()
    creds.rerender(
      <ImProviderCredentialFields
        provider="slack"
        mode="sheet"
        isEdit={true}
        disabled={false}
        idPrefix="s1"
        hasSigningSecret={true}
        hasOutboundCredentials={true}
        testIds={testIds}
        values={values}
        onChange={vi.fn()}
      />,
    )
    expect(creds.getByLabelText("Replace Signing Secret (optional)")).toHaveAttribute(
      "placeholder",
      "Leave blank to keep current secret",
    )
    expect(creds.getByLabelText("Replace Bot User OAuth Token (optional)")).toHaveAttribute(
      "placeholder",
      "Leave blank to keep current token",
    )
    creds.unmount()
  })

  it("renders status badges, empty histories, and primary actions across trigger categories", () => {
    const onEdit = vi.fn()
    const onOpenQr = vi.fn()
    const imList = render(
      <BotTriggersListPanel
        botName="Maia"
        activeTab="im"
        imTriggers={[
          { ...sampleItem("im-paused", "im"), enabled: false, connectionStatus: "paused" },
          { ...sampleItem("im-setup", "im"), connectionStatus: "setup_required" },
          { ...sampleItem("wc-scan", "im"), provider: "wechat", connectionStatus: "scan_required" },
          {
            ...sampleItem("wc-ok", "im"),
            name: "WeChat Connected",
            provider: "wechat",
            connectionStatus: "connected",
          },
          {
            ...sampleItem("wc-off", "im"),
            name: "WeChat Offline",
            provider: "wechat",
            connectionStatus: "machine_offline",
          },
        ]}
        emailTriggers={[
          { ...sampleItem("em-setup", "email"), connectionStatus: "setup_required" },
        ]}
        webhookTriggers={[
          { ...sampleItem("wh-setup", "webhook"), connectionStatus: "setup_required" },
        ]}
        actions={{ onEdit, onOpenQr }}
      />,
    )
    expect(imList.getByText("Paused")).toBeInTheDocument()
    expect(imList.getByText("Scan to connect")).toBeInTheDocument()
    expect(imList.getByText("Machine offline")).toBeInTheDocument()
    expect(imList.getByRole("switch", { name: "Enable im trigger" })).toBeInTheDocument()
    fireEvent.click(imList.getByRole("button", { name: "Finish setup" }))
    fireEvent.click(imList.getByRole("button", { name: "Scan QR" }))
    fireEvent.click(imList.getByRole("button", { name: "Re-scan QR for WeChat Connected" }))
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onOpenQr).toHaveBeenCalledTimes(2)

    imList.rerender(
      <BotTriggersListPanel
        botName="Maia"
        activeTab="email"
        imTriggers={[]}
        emailTriggers={[
          { ...sampleItem("em-setup", "email"), connectionStatus: "setup_required" },
        ]}
        webhookTriggers={[]}
        actions={{ onEdit }}
      />,
    )
    expect(imList.getByRole("button", { name: "Connect Gmail" })).toBeInTheDocument()

    imList.rerender(
      <BotTriggersListPanel
        botName="Maia"
        activeTab="webhook"
        imTriggers={[]}
        emailTriggers={[]}
        webhookTriggers={[
          { ...sampleItem("wh-setup", "webhook"), connectionStatus: "setup_required" },
        ]}
        actions={{ onEdit }}
      />,
    )
    expect(imList.getByRole("button", { name: "Add key" })).toBeInTheDocument()
    imList.unmount()

    const emptyIm = render(
      <BotTriggerHistoryList
        webhook={sampleItem("im-empty", "im")}
        deliveries={[]}
        isLoading={false}
        isError={false}
      />,
    )
    expect(emptyIm.getByText("Recent messages")).toBeInTheDocument()
    expect(
      emptyIm.getByText("No messages yet. Message your bot in Telegram to verify the connection."),
    ).toBeInTheDocument()
    emptyIm.rerender(
      <BotTriggerHistoryList
        webhook={sampleItem("em-empty", "email")}
        deliveries={[]}
        isLoading={false}
        isError={false}
      />,
    )
    expect(emptyIm.getByText("Recent emails")).toBeInTheDocument()
    expect(
      emptyIm.getByText("No emails yet. New messages from allowed senders will appear here."),
    ).toBeInTheDocument()
    emptyIm.unmount()
  })
})
