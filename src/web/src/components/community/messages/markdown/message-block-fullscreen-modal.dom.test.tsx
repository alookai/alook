import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { setLocale } from "#paraglide/runtime"
import { community_messages_block_controls_aria } from "#paraglide/messages/community_messages_block_controls_aria"
import { render } from "@/test/react-dom-harness"
import { MessageBlockFullscreenModal } from "./message-block-fullscreen-modal"

describe("MessageBlockFullscreenModal", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes default toolbar aria-label across locales and honors explicit toolbarLabel", () => {
    setLocale("en", { reload: false })
    const enView = render(
      <MessageBlockFullscreenModal open onOpenChange={vi.fn()} title="Diagram" blockKind="mermaid">
        <div>content</div>
      </MessageBlockFullscreenModal>,
    )
    expect(enView.getByRole("toolbar")).toHaveAttribute(
      "aria-label",
      community_messages_block_controls_aria({ title: "Diagram" }),
    )
    enView.unmount()

    setLocale("zh-CN", { reload: false })
    const zhView = render(
      <MessageBlockFullscreenModal open onOpenChange={vi.fn()} title="Diagram" blockKind="mermaid">
        <div>content</div>
      </MessageBlockFullscreenModal>,
    )
    expect(zhView.getByRole("toolbar")).toHaveAttribute(
      "aria-label",
      community_messages_block_controls_aria({ title: "Diagram" }),
    )
    zhView.unmount()

    const customView = render(
      <MessageBlockFullscreenModal
        open
        onOpenChange={vi.fn()}
        title="Diagram"
        blockKind="mermaid"
        toolbarLabel="Custom controls"
      >
        <div>content</div>
      </MessageBlockFullscreenModal>,
    )
    expect(customView.getByRole("toolbar")).toHaveAttribute("aria-label", "Custom controls")
  })
})
