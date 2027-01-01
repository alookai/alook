import React from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/business-schema-lifecycle"
import { subscribeAutoReloadBlockerChanges } from "@/lib/service-worker/auto-reload-guard"
import { COMPOSER_BASE_SELECTOR } from "@/lib/community/navigation/conversation-dom-contract"
import { InboxInlineReply } from "./inbox-inline-reply"

function renderInlineReply(onSend = vi.fn().mockResolvedValue(undefined)) {
  return {
    onSend,
    view: render(
      <InboxInlineReply
        placeholder="Reply in #general"
        inputLabel="Reply in #general"
        inputTestId="inline-input"
        sendTestId="inline-send"
        onSend={onSend}
      />,
    ),
  }
}

describe("InboxInlineReply", () => {
  it("renders the send button inside the canonical community-composer-base surface", () => {
    const { view } = renderInlineReply()

    const form = view.container.querySelector<HTMLFormElement>('form[data-slot="inbox-reply-composer"]')
    expect(form).not.toBeNull()

    const composerBase = form?.querySelector<HTMLElement>(COMPOSER_BASE_SELECTOR)
    expect(composerBase).not.toBeNull()
    expect(composerBase).toHaveClass(
      "rounded-(--community-composer-top-radius)",
      "bg-muted",
      "shadow-(--e1)",
      "ring-border/40",
    )
    expect(composerBase).not.toHaveClass("rounded-full")

    const sendButton = view.getByTestId("inline-send")
    expect(composerBase?.contains(sendButton)).toBe(true)
    expect(sendButton).toHaveAttribute("data-composer-send-size", "default")
    expect(sendButton).toBeDisabled()

    view.unmount()
  })

  it("restores draft and applies destructive ring on community-composer-base when send is rejected", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: false, error: "Rate limited" })
    const { view } = renderInlineReply(onSend)

    const input = view.getByTestId("inline-input")
    const sendButton = view.getByTestId("inline-send")
    fireEvent.change(input, { target: { value: "Ship it" } })
    expect(sendButton).toBeEnabled()

    fireEvent.click(sendButton)

    await waitFor(() => {
      expect(view.getByRole("alert")).toHaveTextContent("Rate limited")
    })
    expect(input).toHaveValue("Ship it")

    const composerBase = view.container.querySelector<HTMLElement>(COMPOSER_BASE_SELECTOR)
    expect(composerBase).toHaveClass(
      "rounded-(--community-composer-top-radius)",
      "ring-destructive/60",
    )

    view.unmount()
  })

  it("blocks auto-reload while unsent text is entered or a reply is in flight, and unblocks when settled or cleared", async () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    const observedClean: boolean[] = []
    const unsubChanges = subscribeAutoReloadBlockerChanges(() => {
      observedClean.push(isDocumentCleanForAutoUpdate())
    })
    let resolveSend!: () => void
    const onSend = vi.fn(() => new Promise<void>((resolve) => { resolveSend = resolve }))
    const { view } = renderInlineReply(onSend)
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      const input = view.getByTestId("inline-input")
      const sendButton = view.getByTestId("inline-send")

      // Unsent draft blocks auto-reload and clearing unblocks
      fireEvent.change(input, { target: { value: "Draft answer" } })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      observedClean.length = 0
      fireEvent.change(input, { target: { value: "" } })
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      expect(observedClean).toContain(true)

      // Sending keeps auto-reload blocked even after input clears and component unmounts, until onSend settles
      fireEvent.change(input, { target: { value: "Ship it" } })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      fireEvent.click(sendButton)
      expect(onSend).toHaveBeenCalledOnce()
      expect(input).toHaveValue("")
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      view.unmount()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      observedClean.length = 0
      await act(async () => {
        resolveSend()
        await Promise.resolve()
      })
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      expect(observedClean).toContain(true)
    } finally {
      unsubChanges()
      unregisterProbe()
    }
  })

  it("restores draft and displays error when onSend throws synchronously without leaking blocker", async () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    const onSend = vi.fn(() => {
      throw new Error("Sync boom")
    })
    const { view } = renderInlineReply(onSend)
    try {
      const input = view.getByTestId("inline-input")
      fireEvent.change(input, { target: { value: "Keep me" } })
      fireEvent.click(view.getByTestId("inline-send"))

      await waitFor(() => {
        expect(view.getByRole("alert")).toHaveTextContent("Could not send reply — try again.")
      })
      expect(input).toHaveValue("Keep me")
      // Draft restored keeps blocker active until cleared; clearing unblocks (in-flight blocker did not leak)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      fireEvent.change(input, { target: { value: "" } })
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      view.unmount()
      unregisterProbe()
    }
  })

  it("formats domainCode rate_limited and user_blocked via INLINE_REPLY_ERROR_MAP", async () => {
    const { ApiError } = await import("@/lib/errors")
    const { formatInlineReplyError } = await import("./inbox-inline-reply")
    const rl = new ApiError("rate limited", 400, undefined, undefined, { domainCode: "rate_limited" })
    expect(formatInlineReplyError(rl)).toMatch(/too quickly/i)
    const blocked = new ApiError("blocked", 403, undefined, undefined, { domainCode: "user_blocked" })
    expect(formatInlineReplyError(blocked)).toMatch(/cannot send messages/i)
  })
})
