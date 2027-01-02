import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { useConversationFooterSlot } from "@/components/community/messages/composer/conversation-footer-shell"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"

vi.mock("./dm-header-skeleton", () => ({
  DmHeaderSkeleton: ({ onBack }: { onBack?: () => void }) => createElement("div", {
    "data-testid": "dm-header-skeleton",
    "data-reserves-back": String(typeof onBack === "function"),
  }),
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: ({ loading, variant }: { loading?: boolean; variant?: string }) => {
    const footerSlot = useConversationFooterSlot()
    return createElement("div", {
      "data-testid": "message-list",
      "data-loading": String(Boolean(loading)),
      "data-variant": variant,
      "data-capsule-height": String(footerSlot?.capsuleHeight ?? 0),
    })
  },
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  ComposerSkeleton: () => createElement("div", { "data-testid": "composer-skeleton" }),
}))

import { DmLoadingFrame } from "./dm-loading-frame"

describe("DmLoadingFrame", () => {
  it("uses DM header, message, and composer skeletons with aligned tail clearance", () => {
    const view = render(createElement(DmLoadingFrame, { reserveBackSlot: true }))

    expect(screen.getByTestId("dm-header-skeleton"))
      .toHaveAttribute("data-reserves-back", "true")
    expect(screen.getByTestId("message-list")).toHaveAttribute("data-loading", "true")
    expect(screen.getByTestId("message-list")).toHaveAttribute("data-variant", "dm")
    expect(screen.getByTestId("message-list")).toHaveAttribute("data-capsule-height", String(CONVERSATION_TAIL_SPACE_PX))
    expect(screen.getByTestId("composer-skeleton")).toBeInTheDocument()
    expect(view.container.querySelector('[data-slot="community-conversation-footer"]')).not.toBeNull()
    expect(screen.getByLabelText("Loading direct message"))
      .toHaveAttribute("aria-busy", "true")
  })
})

it("reserves responsive mobile leading space in the route's default server fallback", () => {
  const markup = renderToStaticMarkup(createElement(DmLoadingFrame))
  expect(markup).toContain('data-reserves-back="true"')
})
