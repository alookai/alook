import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"

vi.mock("@/components/brand/alook-loading/alook-loading", () => ({
  AlookLoading: () => null,
}))

vi.mock("@/components/community/machines/machine-list-skeleton", () => ({
  MachineListSkeleton: ({ reserveBackSlot }: { reserveBackSlot?: boolean }) => createElement("div", {
    "data-testid": "machine-skeleton",
    "data-reserve-back-slot": String(Boolean(reserveBackSlot)),
  }),
}))
vi.mock("@/components/community/bots/bot-list-skeleton", () => ({
  BotListSkeleton: ({ reserveBackSlot }: { reserveBackSlot?: boolean }) => createElement("div", {
    "data-testid": "bot-skeleton",
    "data-reserve-back-slot": String(Boolean(reserveBackSlot)),
  }),
}))
vi.mock("@/components/community/bots/bot-pii-skeleton", () => ({
  BotPiiSkeleton: ({ reserveBackSlot }: { reserveBackSlot?: boolean }) => createElement("div", {
    "data-testid": "privacy-skeleton",
    "data-reserve-back-slot": String(Boolean(reserveBackSlot)),
  }),
}))
vi.mock("@/components/community/social/friends-page-skeleton", () => ({
  FriendsPageSkeleton: ({ reserveBackSlot }: { reserveBackSlot?: boolean }) => createElement("div", {
    "data-testid": "friends-skeleton",
    "data-reserve-back-slot": String(Boolean(reserveBackSlot)),
  }),
}))
vi.mock("@/components/community/channels/dm/dm-loading-frame", () => ({
  DmLoadingFrame: ({ reserveBackSlot }: { reserveBackSlot?: boolean }) => createElement("div", {
    "data-testid": "dm-skeleton",
    "data-reserve-back-slot": String(Boolean(reserveBackSlot)),
  }),
}))
vi.mock("@/components/community/channels/conversation-resolution-pending-frame", () => ({
  ConversationResolutionPendingFrame: ({ subtype = "unknown" }: { subtype?: string }) => createElement("main", {
    "data-testid": "conversation-resolution",
    "data-subtype": subtype,
    "aria-label": "Resolving conversation",
    "aria-busy": "true",
  }),
}))
vi.mock("@/components/ui/skeleton", () => ({
  Skeleton: () => createElement("div", { "data-testid": "skeleton" }),
}))

import { CommunityPendingFrame } from "./community-pending-frame"

function renderFrame(href: string, reserveBackSlot = true) {
  return render(createElement(CommunityPendingFrame, { href, reserveBackSlot }))
}

describe("CommunityPendingFrame", () => {
  it("does not expose a route-surface transition protocol", () => {
    for (const href of ["/c/me", "/c/me/dm_1", "/c/me/machines", "/c/channels/s1", "/c/channels/s1/c1"]) {
      const rendered = renderFrame(href)
      expect(rendered.container.querySelector("[data-community-mobile-transition]"))
        .not.toBeInTheDocument()
      rendered.unmount()
    }
  })

  it.each([
    ["/c", "route-resolution", "Resolving community route"],
    ["/c/me", "me-root", "Loading your space"],
    ["/c/channels/s1", "server-landing", "Loading server"],
    ["/c/channels/s1/settings", "server-landing", "Loading server"],
    ["/c/channels/s1/c1", "server-conversation", "Resolving conversation"],
    ["/c/me/not%5Cdm", "route-resolution", "Resolving community route"],
  ])("shares one visual for unresolved %s and preserves its semantic owner", (href, kind, label) => {
    const rendered = renderFrame(href)
    expect(screen.getByLabelText(label)).toHaveAttribute("aria-busy", "true")
    expect(rendered.container.querySelector(`[data-community-main-kind="${kind}"]`))
      .toBeInTheDocument()
    expect(rendered.container.querySelectorAll("header, button, a, form, textarea")).toHaveLength(0)
  })

  it.each(["/c/me/dm_1", "/c/me/machines", "/c/me/bots", "/c/me/friends", "/c/me/privacy"])(
    "keeps the known layout for %s", (href) => {
      const rendered = renderFrame(href)
      expect(rendered.container.querySelector('[aria-label="Resolving community route"]'))
        .not.toBeInTheDocument()
    },
  )

  it("selects destination-specific @me skeletons and reserves a non-interactive Back slot", () => {
    let rendered = renderFrame("/c/me/machines?from=shortcut")
    expect(screen.getByTestId("machine-skeleton")).toHaveAttribute("data-reserve-back-slot", "true")
    rendered.unmount()

    rendered = renderFrame("/c/me/bots")
    expect(screen.getByTestId("bot-skeleton")).toHaveAttribute("data-reserve-back-slot", "true")
    rendered.unmount()

    rendered = renderFrame("/c/me/privacy")
    expect(screen.getByTestId("privacy-skeleton")).toHaveAttribute("data-reserve-back-slot", "true")
    rendered.unmount()

    renderFrame("/c/me/friends#new")
    expect(screen.getByTestId("friends-skeleton"))
      .toHaveAttribute("data-reserve-back-slot", "true")
  })

  it("separates neutral Me from DM and channel mobile Back geometry", () => {
    let rendered = renderFrame("/c/me")
    expect(screen.getByLabelText("Loading your space")).toHaveAttribute("aria-busy", "true")
    rendered.unmount()

    rendered = renderFrame("/c/me/dm_1")
    expect(screen.getByTestId("dm-skeleton")).toHaveAttribute("data-reserve-back-slot", "true")
    rendered.unmount()

    rendered = renderFrame("/c/channels/s1/c1")
    expect(screen.getByTestId("conversation-resolution")).toBeInTheDocument()
    rendered.unmount()

    renderFrame("/c/channels/s1")
    expect(screen.getByLabelText("Loading server")).toHaveAttribute("aria-busy", "true")
  })

  it.each(["text", "forum", "thread"] as const)("forwards a known navigation subtype without changing route ownership: %s", (subtype) => {
    const rendered = render(createElement(CommunityPendingFrame, {
      href: "/c/channels/s1/c1",
      conversationSubtype: subtype,
    }))
    expect(screen.getByTestId("conversation-resolution"))
      .toHaveAttribute("data-subtype", subtype)
    expect(rendered.container.querySelector('[data-community-main-kind="server-conversation"]'))
      .toBeInTheDocument()
  })

  it("retains a structural thread checkpoint independently of layout measurement", () => {
    const rendered = render(createElement(CommunityPendingFrame, {
      href: "/c/channels/s1/post1", conversationSubtype: "thread",
    }))
    expect(screen.getByTestId("conversation-resolution")).toHaveAttribute("data-subtype", "thread")
    expect(screen.getByTestId("community-pending-main-server-conversation")).not.toHaveAttribute("aria-label")
    expect(rendered.container.querySelector('[data-community-main-kind="server-conversation"]')).toBeInTheDocument()
    expect(rendered.container.querySelectorAll("header, button, a, form, textarea")).toHaveLength(0)
  })

  it("uses a neutral route-resolution frame for malformed paths", () => {
    const rendered = renderFrame(["/c/channels/s1/c1", "extra"].join("/"))
    expect(screen.getByLabelText("Resolving community route")).toBeInTheDocument()
    expect(rendered.container.querySelector('[data-testid="conversation-resolution"]'))
      .not.toBeInTheDocument()
    expect(rendered.container.querySelector('[data-testid="dm-skeleton"]')).not.toBeInTheDocument()
  })
})
