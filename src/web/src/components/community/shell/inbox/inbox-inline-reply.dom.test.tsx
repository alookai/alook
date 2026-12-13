import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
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
})
