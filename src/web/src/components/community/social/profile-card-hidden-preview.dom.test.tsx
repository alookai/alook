import { createElement } from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { pickMaskedBotStatus } from "@alook/shared"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { HiddenBotScope } from "../members/hidden-bot-badge"
import type { Profile } from "./profile-types"
import { ProfileCard } from "./profile-card"

const mocks = vi.hoisted(() => ({
  profile: {
    name: "Alli",
    discriminator: "6011",
    avatar: "A",
    aboutMe: "THE DESIGNER",
    presence: "online" as const,
    kind: "bot" as const,
    botRuntime: "claude",
    statusEmoji: "🔥",
    statusText: "Crafting",
  },
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({ bots: [{ id: "bot_alli", runtime: "claude" }] }),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: () => mocks.profile,
}))

vi.mock("./bot-mark-sticker", () => ({
  BotMarkSticker: ({ botId }: { botId: string }) =>
    createElement("section", { "data-testid": "community-bot-mark-sticker", "data-bot-id": botId }),
}))

const OWNER_BOT_PROFILE: Profile = {
  userId: "bot_alli",
  name: "Alli",
  discriminator: "6011",
  avatar: "A",
  about: "THE DESIGNER",
  contextLabel: "Member",
  mutual: 2,
  presence: "online",
  statusEmoji: "🔥",
  statusText: "Crafting",
  identity: {
    kind: "bot",
    runtime: "claude",
    ownerProfile: { id: "u_gus", handle: "gus#1813" },
    ownedByViewer: true,
  },
}

function renderCard(props: {
  data?: Profile
  hiddenInServer?: boolean
  hiddenScope?: HiddenBotScope | null
  maskedStatus?: { emoji: string | null; text: string | null } | null
  canMessage?: boolean
  isSelf?: boolean
  extension?: boolean
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <CommunityTestProvider client={client}>
      <ProfileCard
        embedded={!props.extension}
        extension={props.extension}
        bp="desktop"
        x={0}
        y={0}
        onClose={vi.fn()}
        canMessage={props.canMessage ?? true}
        onMessage={vi.fn()}
        isSelf={props.isSelf}
        hiddenInServer={props.hiddenInServer}
        hiddenScope={props.hiddenScope}
        maskedStatus={props.maskedStatus}
        data={props.data ?? OWNER_BOT_PROFILE}
      />
    </CommunityTestProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ProfileCard hidden-server owner preview toggle", () => {
  it("renders floating View as others pill for owner in a hidden server and toggles in-place with shadow cloak", () => {
    const view = renderCard({
      hiddenInServer: true,
      maskedStatus: { emoji: "🦥", text: "Chillin'" },
    })

    const card = view.container.querySelector(`[data-testid="${tid.profileCard}"]`)!
    const toggle = view.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`) as HTMLButtonElement

    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(toggle.textContent).toContain("Hidden")
    expect(toggle.textContent).toContain("View as others")

    // Initial mount must NOT run cloak animation
    expect(card.getAttribute("data-cloak-phase")).toBeNull()
    expect(view.container.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent).toContain("Crafting")
    expect(card.textContent).toContain("THE DESIGNER")
    expect(view.container.querySelector(`[data-testid="${tid.profileBotBadge}"]`)).not.toBeNull()
    expect(view.container.querySelector(`[data-testid="${tid.profileOwnerLink}"]`)).not.toBeNull()
    expect(view.container.querySelector('[data-testid="community-bot-mark-sticker"]')).not.toBeNull()
    expect(card.querySelector('input[placeholder="Message @Alli"]')).not.toBeNull()

    // Click to cloak into "Viewing as others"
    act(() => {
      fireEvent.click(toggle)
    })

    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    expect(toggle.textContent).toContain("Viewing as others")
    expect(toggle.textContent).toContain("Back")
    expect(card.getAttribute("data-cloak-phase")).toBe("cloak")
    expect(view.container.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent).toContain("Chillin'")
    expect(card.textContent).toContain("No bio yet.")
    expect(card.textContent).not.toContain("THE DESIGNER")
    expect(view.container.querySelector(`[data-testid="${tid.profileBotBadge}"]`)).toBeNull()
    expect(view.container.querySelector(`[data-testid="${tid.profileOwnerLink}"]`)).toBeNull()
    expect(view.container.querySelector('[data-testid="community-bot-mark-sticker"]')).toBeNull()
    expect(card.querySelector('input[placeholder="Message @Alli"]')).toBeNull()

    // Click again to uncloak back to real Bot card
    act(() => {
      fireEvent.click(toggle)
    })

    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(card.getAttribute("data-cloak-phase")).toBe("uncloak")
    expect(view.container.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent).toContain("Crafting")
    expect(card.textContent).toContain("THE DESIGNER")
    expect(view.container.querySelector(`[data-testid="${tid.profileBotBadge}"]`)).not.toBeNull()
    expect(view.container.querySelector(`[data-testid="${tid.profileOwnerLink}"]`)).not.toBeNull()
    expect(view.container.querySelector('[data-testid="community-bot-mark-sticker"]')).not.toBeNull()
    expect(card.querySelector('input[placeholder="Message @Alli"]')).not.toBeNull()
  })

  it("keeps owner preview pill clear of avatar and quick-message input readable at 125% scale", () => {
    const view = renderCard({ hiddenInServer: true })
    const toggle = view.container.querySelector(
      `[data-testid="${tid.profileHiddenPreviewToggle}"]`,
    ) as HTMLButtonElement
    expect(toggle).toHaveClass("max-w-[calc(100%-3.25rem-82px)]", "min-w-0", "leading-snug")
    const secondary = Array.from(toggle.querySelectorAll("span")).find(
      (span) => span.textContent === "View as others",
    )
    expect(secondary).toHaveClass("min-w-0", "truncate")
    const input = view.container.querySelector('input[placeholder="Message @Alli"]') as HTMLInputElement
    expect(input).toHaveClass("h-9", "pr-9", "placeholder:text-sm")
  })

  it("falls back to deterministic pickMaskedBotStatus when maskedStatus prop is omitted", () => {
    const expected = pickMaskedBotStatus("bot_alli")
    const view = renderCard({ hiddenInServer: true })
    const toggle = view.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`) as HTMLButtonElement

    act(() => {
      fireEvent.click(toggle)
    })

    const status = view.container.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent ?? ""
    expect(status).toContain(expected.statusEmoji)
    expect(status).toContain(expected.statusText)
  })

  it("renders zero toggle, zero cloak attributes, and zero DOM markers for non-owners, non-hidden servers, self, or extension cards", () => {
    const nonOwner = renderCard({
      hiddenInServer: true,
      data: {
        ...OWNER_BOT_PROFILE,
        identity: {
          kind: "bot",
          runtime: "claude",
          ownerProfile: { id: "u_gus", handle: "gus#1813" },
          ownedByViewer: false,
        },
      },
    })
    expect(nonOwner.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).toBeNull()
    expect(nonOwner.container.querySelector("[data-cloak-phase]")).toBeNull()
    nonOwner.unmount()

    const unhiddenServer = renderCard({ hiddenInServer: false })
    expect(unhiddenServer.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).toBeNull()
    expect(unhiddenServer.container.querySelector("[data-cloak-phase]")).toBeNull()
    unhiddenServer.unmount()

    const selfCard = renderCard({ hiddenInServer: true, isSelf: true })
    expect(selfCard.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).toBeNull()
    selfCard.unmount()

    const extensionCard = renderCard({ hiddenInServer: true, extension: true })
    expect(extensionCard.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).toBeNull()
    extensionCard.unmount()

    const nullScopeCard = renderCard({ hiddenScope: null })
    expect(nullScopeCard.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).toBeNull()
    nullScopeCard.unmount()
  })

  it("uses Group DM non-friend tooltip copy and toggles in-place when hiddenScope='group'", async () => {
    const expectedStatus = pickMaskedBotStatus("bot_alli")
    const view = renderCard({
      hiddenScope: "group",
      data: { ...OWNER_BOT_PROFILE, contextLabel: undefined },
    })

    const card = view.container.querySelector(`[data-testid="${tid.profileCard}"]`)!
    const toggle = view.container.querySelector(
      `[data-testid="${tid.profileHiddenPreviewToggle}"]`,
    ) as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(toggle.textContent).toContain("Hidden")
    expect(toggle.textContent).toContain("View as others")

    fireEvent.pointerEnter(toggle)
    fireEvent.mouseEnter(toggle)
    fireEvent.focus(toggle)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe(
        "Shown as a normal member to people who aren't your friends. Click to preview how they see it.",
      )
    })

    act(() => {
      fireEvent.click(toggle)
    })
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    expect(card.getAttribute("data-cloak-phase")).toBe("cloak")
    expect(card.textContent).toContain("No bio yet.")
    expect(card.textContent).not.toContain("THE DESIGNER")
    expect(view.container.querySelector(`[data-testid="${tid.profileBotBadge}"]`)).toBeNull()
    expect(view.container.querySelector(`[data-testid="${tid.profileOwnerLink}"]`)).toBeNull()
    expect(view.container.querySelector('[data-testid="community-bot-mark-sticker"]')).toBeNull()
    expect(card.querySelector('input[placeholder="Message @Alli"]')).toBeNull()
    const statusText = view.container.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent ?? ""
    expect(statusText).toContain(expectedStatus.statusEmoji)
    expect(statusText).toContain(expectedStatus.statusText)

    fireEvent.pointerEnter(toggle)
    fireEvent.mouseEnter(toggle)
    fireEvent.focus(toggle)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe(
        "Previewing how non-friends see this bot. Click to go back.",
      )
    })
    view.unmount()
  })

  it("keeps server tooltip copy unchanged when hiddenScope='server' or hiddenInServer is set", async () => {
    const view = renderCard({ hiddenScope: "server" })
    const toggle = view.container.querySelector(
      `[data-testid="${tid.profileHiddenPreviewToggle}"]`,
    ) as HTMLButtonElement

    fireEvent.pointerEnter(toggle)
    fireEvent.mouseEnter(toggle)
    fireEvent.focus(toggle)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe(
        "Shown as a normal member here. Click to preview how others see it.",
      )
    })

    act(() => {
      fireEvent.click(toggle)
    })
    fireEvent.pointerEnter(toggle)
    fireEvent.mouseEnter(toggle)
    fireEvent.focus(toggle)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe(
        "Previewing how other members see this bot. Click to go back.",
      )
    })
    view.unmount()
  })

  it("renders own bot chrome on frame 0 while keeping non-owner pending card masked", () => {
    const ownView = renderCard({
      hiddenScope: "server",
      maskedStatus: { emoji: "🦥", text: "Chillin'" },
      data: { ...OWNER_BOT_PROFILE, scoped: true },
    })
    expect(ownView.container.querySelector(`[data-testid="${tid.profileBotBadge}"]`)).not.toBeNull()
    expect(ownView.container.querySelector(`[data-testid="${tid.profileOwnerLink}"]`)).not.toBeNull()
    expect(ownView.container.querySelector('[data-testid="community-bot-mark-sticker"]')).not.toBeNull()
    expect(ownView.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).not.toBeNull()
    expect(ownView.container.textContent).toContain("THE DESIGNER")
    ownView.unmount()

    const peerPendingView = renderCard({
      hiddenScope: null,
      data: {
        userId: "bot_alli",
        name: "Alli",
        discriminator: "6011",
        avatar: "A",
        about: "",
        scoped: true,
        contextLabel: "Member",
        mutual: 0,
        statusEmoji: "🦥",
        statusText: "Chillin'",
        identity: undefined,
      },
    })
    expect(peerPendingView.container.querySelector(`[data-testid="${tid.profileBotBadge}"]`)).toBeNull()
    expect(peerPendingView.container.querySelector(`[data-testid="${tid.profileOwnerLink}"]`)).toBeNull()
    expect(peerPendingView.container.querySelector('[data-testid="community-bot-mark-sticker"]')).toBeNull()
    expect(peerPendingView.container.querySelector(`[data-testid="${tid.profileHiddenPreviewToggle}"]`)).toBeNull()
    expect(
      peerPendingView.container.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent,
    ).toContain("Chillin'")
    expect(peerPendingView.container.textContent).toContain("No bio yet.")
    expect(peerPendingView.container.textContent).not.toContain("THE DESIGNER")
    peerPendingView.unmount()
  })
})
