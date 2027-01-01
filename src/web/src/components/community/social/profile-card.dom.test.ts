import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, it, expect, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  displayOwnerHandle,
  resolveAuditPreviewPlacement,
  resolveCardStatus,
  resolveProfileBackdropSeed,
} from "./profile-card"
import { ProfileCard } from "./profile-card"
import { ComposerSendButton } from "../messages/composer/composer-send-button"
import { serializeBeamSeed } from "@/lib/avatar/seed-url"
import { tid } from "@/lib/community/testids"
import type { Profile } from "@/components/community/social/profile-types"

const mocks = vi.hoisted(() => ({
  profile: undefined as {
    botRuntime?: string | null
    statusEmoji?: string | null
    statusText?: string | null
    presence?: "online" | "offline"
    kind?: "human" | "bot"
  } | undefined,
  interruptAgent: vi.fn(),
  bots: [{ id: "agent_1", runtime: "claude" }, { id: "user_1", runtime: "claude" }],
  stop: undefined as (() => void) | undefined,
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({ bots: mocks.bots }),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: () => mocks.profile,
}))

vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsInterruptAgent: mocks.interruptAgent,
}))

vi.mock("./bot-mark-sticker", () => ({
  BotMarkSticker: ({
    botId,
    active,
    showStop,
    stopPending,
    onStop,
  }: {
    botId: string
    active: boolean
    showStop: boolean
    stopPending: boolean
    onStop: () => void
  }) => {
    mocks.stop = onStop
    return createElement(
      "section",
      {
        "data-testid": "community-bot-mark-sticker",
        "data-bot-id": botId,
        "data-active": active ? "true" : "false",
      },
      showStop
        ? createElement("button", {
            type: "button",
            onClick: onStop,
            disabled: stopPending,
            "aria-label": stopPending
              ? "Stopping current agent turn"
              : "Stop current agent turn",
          }, stopPending ? "Stopping…" : "Stop")
        : null,
    )
  },
}))

afterEach(() => {
  vi.useRealTimers()
  mocks.interruptAgent.mockReset()
  mocks.profile = undefined
  mocks.stop = undefined
  mocks.bots = [{ id: "agent_1", runtime: "claude" }, { id: "user_1", runtime: "claude" }]
})

function renderProfile(
  overrides: Partial<Profile> = {},
  activityStatus?: { emoji: string; text: string },
  isSelf = false,
) {
  mocks.profile = activityStatus
    ? { presence: "online", statusEmoji: activityStatus.emoji, statusText: activityStatus.text }
    : undefined
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(ProfileCard, {
      embedded: true,
      data: {
        name: "Ren",
        userId: "user_1",
        avatar: "R",
        about: "",
        mutual: 0,
        ...overrides,
      },
      x: 0,
      y: 0,
      bp: "desktop",
      onClose: () => undefined,
      isSelf,
    }),
  ))
}

function interactiveProfile(
  queryClient: QueryClient,
  activityStatus: { emoji: string; text: string },
  bp: "mobile" | "desktop" = "desktop",
) {
  mocks.profile = {
    presence: "online",
    statusEmoji: activityStatus.emoji,
    statusText: activityStatus.text,
  }
  return createElement(
    CommunityTestProvider,
    { client: queryClient },
    createElement(ProfileCard, {
      embedded: true,
      data: {
        name: "Ren",
        userId: "agent_1",
        avatar: "R",
        about: "",
        mutual: 0,
        identity: {
          kind: "bot",
          ownerProfile: { id: "owner_1", handle: "Owner#0042" },
          ownedByViewer: true,
        },
      },
      x: 0,
      y: 0,
      bp,
      onClose: () => undefined,
    }),
  )
}

function findInterruptButton(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>(
    'button[aria-label="Stop current agent turn"], button[aria-label="Stopping current agent turn"]',
  )
}

describe("ProfileCard contextual metadata", () => {
  it.each([
    ["desktop", "button"], ["desktop", "Enter"],
    ["mobile", "button"], ["mobile", "Enter"],
  ] as const)("shows messaging only with current permission and sends through the original callback on %s via %s", (bp, action) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onMessage = vi.fn(), onClose = vi.fn()
    const props = { embedded: true, data: { name: "Peer", userId: "peer" }, x: 0, y: 0, bp, onMessage, onClose }
    const card = (overrides = {}) => createElement(CommunityTestProvider, { client }, createElement(ProfileCard, { ...props, ...overrides }))
    const view = render(card())
    expect(view.queryByRole("textbox")).toBeNull()
    expect(view.queryByRole("button", { name: "Open DM" })).toBeNull()
    view.rerender(card({ canMessage: true }))
    const sendButton = view.getByRole("button", { name: "Send message" })
    expect(sendButton).toBeDisabled()
    expect(sendButton).toHaveAttribute("data-composer-send-size", "sm")
    expect(sendButton.className).toContain("size-7")
    expect(view.getByRole("button", { name: "Open DM" })).toBeEnabled()
    fireEvent.change(view.getByRole("textbox"), { target: { value: "   " } })
    expect(view.getByRole("button", { name: "Send message" })).toBeDisabled()
    fireEvent.change(view.getByRole("textbox"), { target: { value: " hello " } })
    expect(view.getByRole("button", { name: "Send message" })).toBeEnabled()
    view.rerender(card({ canMessage: false }))
    expect(view.queryByRole("textbox")).toBeNull()
    expect(view.queryByRole("button", { name: "Send message" })).toBeNull()
    expect(view.queryByRole("button", { name: "Open DM" })).toBeNull()
    expect(onMessage).not.toHaveBeenCalled()
    view.rerender(card({ canMessage: true }))
    fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter", isComposing: true })
    expect(onMessage).not.toHaveBeenCalled()
    if (action === "button") fireEvent.click(view.getByRole("button", { name: "Send message" }))
    else fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith("peer", "hello")
    if (bp === "mobile") expect(onClose).toHaveBeenCalledOnce()
    else expect(onClose).not.toHaveBeenCalled()
    expect((view.getByRole("textbox") as HTMLInputElement).value).toBe("")
  })

  it.each(["desktop", "mobile"] as const)("opens DM directly with an empty draft and closes the card on %s", (bp) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onMessage = vi.fn(), onClose = vi.fn()
    const view = render(createElement(CommunityTestProvider, { client }, createElement(ProfileCard, {
      embedded: bp === "mobile",
      data: { name: "Peer", userId: "peer" },
      x: 10,
      y: 10,
      bp,
      canMessage: true,
      onMessage,
      onClose,
    })))
    const openDmButton = view.getByRole("button", { name: "Open DM" })
    expect(openDmButton).toHaveAttribute("data-variant", "outline")
    expect(openDmButton).toHaveAttribute("data-size", "icon-lg")
    fireEvent.click(openDmButton)
    expect(onMessage).toHaveBeenCalledExactlyOnceWith("peer", "")
    if (bp === "mobile") {
      expect(onClose).toHaveBeenCalledOnce()
    } else {
      expect(view.queryByRole("button", { name: "Open DM" })).toBeNull()
    }
    view.unmount()
  })

  it("renders ComposerSendButton compact sm geometry while keeping default geometry unchanged", () => {
    const defaultView = render(createElement(ComposerSendButton, { onClick: vi.fn() }))
    const defaultButton = defaultView.getByRole("button", { name: "Send message" })
    expect(defaultButton).toHaveAttribute("data-composer-send-size", "default")
    expect(defaultButton.className).toContain("size-8")
    expect(defaultButton.querySelector("svg")?.getAttribute("class")).toContain("size-5")
    defaultView.rerender(createElement(ComposerSendButton, { sending: true, onClick: vi.fn() }))
    expect(defaultButton.querySelector("svg")?.getAttribute("class")).toContain("size-4")
    defaultView.unmount()

    const smView = render(createElement(ComposerSendButton, { size: "sm", onClick: vi.fn() }))
    const smButton = smView.getByRole("button", { name: "Send message" })
    expect(smButton).toHaveAttribute("data-composer-send-size", "sm")
    expect(smButton.className).toContain("size-7")
    expect(smButton.querySelector("svg")?.getAttribute("class")).toContain("size-4")
    smView.rerender(createElement(ComposerSendButton, { size: "sm", sending: true, onClick: vi.fn() }))
    expect(smButton.querySelector("svg")?.getAttribute("class")).toContain("size-3.5")
    smView.unmount()
  })

  it.each([
    { isSelf: true },
    { onMessage: undefined },
    { data: { name: "Unknown" } },
  ])("withholds messaging even with a true permission when the card cannot send (%j)", (overrides) => {
    const client = new QueryClient()
    const view = render(createElement(CommunityTestProvider, { client }, createElement(ProfileCard, {
      embedded: true, data: { name: "Peer", userId: "peer" }, x: 0, y: 0,
      bp: "desktop", onClose: vi.fn(), onMessage: vi.fn(), canMessage: true, ...overrides,
    })))
    expect(view.queryByRole("textbox")).toBeNull()
    expect(view.queryByRole("button", { name: "Send message" })).toBeNull()
    expect(view.queryByRole("button", { name: "Open DM" })).toBeNull()
  })

  it("omits the badge when no context label exists", () => {
    const html = renderProfile()

    expect(html).not.toContain("community-profile-context-badge")
    expect(html).not.toContain(">Member<")
  })

  it("renders an explicit context label", () => {
    const html = renderProfile({ contextLabel: "Admin" })

    expect(html).toContain('data-testid="community-profile-context-badge"')
    expect(html).toContain("Admin")
  })

  it("keeps mutual-server metadata without a context label", () => {
    const html = renderProfile({ mutual: 2 })

    expect(html).not.toContain("community-profile-context-badge")
    expect(html).toContain("2 mutual servers")
  })

  it("shows every bot's clickable owner and backend badge while withholding preview from nonowners", () => {
    const html = renderProfile({
      identity: {
        kind: "bot",
        runtime: "codex-app",
        ownerProfile: { id: "owner_1", handle: "Owner#0042" },
        ownedByViewer: false,
      },
    })

    expect(html).toContain('data-testid="community-profile-bot-badge"')
    expect(html).toContain('data-provider-logo="codex"')
    expect(html).toContain(">Codex App</span>")
    expect(html).not.toContain(">Bot<")
    expect(html).toContain('data-testid="community-profile-owner-link"')
    expect(html).toContain(">@Owner</span>")
    expect(html).not.toContain(">@Owner#0042</span>")
    expect(html).toContain('aria-label="Open owner profile @Owner#0042"')
    expect(html).not.toContain("community-bot-mark-sticker")
  })

  it("prefers live canonical botRuntime updates and falls back to Bot only when runtime is absent", () => {
    const fallback = renderProfile({
      identity: {
        kind: "bot",
        runtime: null,
        ownerProfile: { id: "owner_1", handle: "Owner#0042" },
        ownedByViewer: false,
      },
    })
    expect(fallback).toContain('data-testid="community-profile-bot-badge"')
    expect(fallback).toContain("Bot</span>")

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.profile = { botRuntime: "agy" }
    const view = render(createElement(CommunityTestProvider, { client }, createElement(ProfileCard, {
      embedded: true,
      data: {
        name: "Evan",
        userId: "agent_1",
        identity: {
          kind: "bot",
          runtime: "codex-app",
          ownerProfile: { id: "owner_1", handle: "Owner#0042" },
          ownedByViewer: false,
        },
      },
      x: 0,
      y: 0,
      bp: "desktop",
      onClose: vi.fn(),
    })))
    const badge = view.getByTestId("community-profile-bot-badge")
    expect(badge).toHaveTextContent("Antigravity CLI")
    expect(badge.querySelector('[data-provider-logo="antigravity"]')).not.toBeNull()
    view.unmount()
  })

  it("mounts the mark sticker only for the owning viewer", () => {
    const html = renderProfile({
      identity: {
        kind: "bot",
        ownerProfile: { id: "owner_1", handle: "Owner#0042" },
        ownedByViewer: true,
      },
    })

    expect(html).toContain('data-testid="community-bot-mark-sticker"')
  })

  it("shows Stop only for the owner while the bot is truly running", () => {
    const identity: Profile["identity"] = {
      kind: "bot",
      ownerProfile: { id: "owner_1", handle: "Owner#0042" },
      ownedByViewer: true,
    }
    const running = renderProfile({ identity }, { emoji: "⚡", text: "Working on it" })
    const starting = renderProfile({ identity }, { emoji: "🌀", text: "Waking up" })
    const nonowner = renderProfile({
      identity: { ...identity, ownedByViewer: false },
    }, { emoji: "⚡", text: "Working on it" })

    expect(running).toContain(">Stop</button>")
    expect(starting).not.toContain(">Stop</button>")
    expect(nonowner).not.toContain(">Stop</button>")
  })

  it.each([undefined, "offline"] as const)("suppresses active bot preset and Stop button when presence is %s while preserving custom status", (presence) => {
    const identity: Profile["identity"] = {
      kind: "bot",
      ownerProfile: { id: "owner_1", handle: "Owner#0042" },
      ownedByViewer: true,
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.profile = { presence, statusEmoji: "⚡", statusText: "Working on it" }
    const activeOffline = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileCard, {
        embedded: true,
        data: { name: "Ren", userId: "agent_1", avatar: "R", about: "", mutual: 0, identity },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => undefined,
      }),
    ))
    expect(activeOffline).not.toContain("Working on it")
    expect(activeOffline).not.toContain(">Stop</button>")

    mocks.profile = { presence, statusEmoji: "🎨", statusText: "Designing" }
    const customOffline = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileCard, {
        embedded: true,
        data: { name: "Ren", userId: "agent_1", avatar: "R", about: "", mutual: 0, identity },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => undefined,
      }),
    ))
    expect(customOffline).toContain("Designing")
    expect(customOffline).not.toContain(">Stop</button>")
  })

  it.each([undefined, "offline"] as const)("suppresses offline bot preset via globalProfile.kind='bot' before data.identity finishes loading (%s)", (presence) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.profile = {
      kind: "bot",
      presence,
      statusEmoji: "⚡",
      statusText: "Working on it",
    }
    const html = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileCard, {
        embedded: true,
        data: { name: "Ren", userId: "agent_loading", avatar: "R", about: "", mutual: 0 },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => undefined,
      }),
    ))
    expect(html).not.toContain("Working on it")
    expect(html).not.toContain(">Stop</button>")
  })

  it("keeps an entered message when asynchronous bot ownership arrives", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const data: Profile = { name: "Ren", userId: "agent_1" }
    const card = (identity?: Profile["identity"]) => createElement(CommunityTestProvider, { client }, createElement(ProfileCard, {
      data: { ...data, identity }, embedded: true, canMessage: true, onMessage: vi.fn(),
      x: 0, y: 0, bp: "desktop", onClose: vi.fn(),
    }))
    const renderer = render(card())
    fireEvent.change(renderer.getByRole("textbox"), { target: { value: "Keep this draft" } })
    renderer.rerender(card({ kind: "bot", ownerProfile: { id: "owner_1", handle: "Owner#0042" }, ownedByViewer: true }))
    expect(renderer.getByRole("textbox")).toHaveValue("Keep this draft")
  })

  it.each(["desktop", "mobile"] as const)("waits for owner runtime and omits unsupported agy Stop on %s", async (bp) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const status = { emoji: "⚡", text: "Working on it" }
    mocks.bots = []
    const renderer = render(interactiveProfile(queryClient, status, bp))
    expect(findInterruptButton(renderer.container)).toBeNull()
    await act(async () => mocks.stop?.())
    mocks.bots = [{ id: "agent_1", runtime: "agy" }]
    renderer.rerender(interactiveProfile(queryClient, status, bp))
    expect(findInterruptButton(renderer.container)).toBeNull()
    await act(async () => mocks.stop?.())
    expect(renderer.container.textContent).not.toContain("Stopping…")
    expect(mocks.interruptAgent).not.toHaveBeenCalled()
    mocks.bots = [{ id: "agent_1", runtime: "antigravity" }]
    renderer.rerender(interactiveProfile(queryClient, status, bp))
    await act(async () => findInterruptButton(renderer.container)?.click())
    expect(mocks.interruptAgent).toHaveBeenCalledTimes(1)
    mocks.bots = [{ id: "agent_1", runtime: "agy" }]
    renderer.rerender(interactiveProfile(queryClient, status, bp))
    expect(findInterruptButton(renderer.container)).toBeNull()
  })

  it("sends once and enters a disabled loading state until exact Idle arrives", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderer = render(interactiveProfile(
      queryClient,
      { emoji: "⚡", text: "Working on it" },
    ))

    const stop = findInterruptButton(renderer.container)
    expect(stop?.disabled).toBe(false)
    await act(async () => {
      stop?.click()
    })
    await act(async () => findInterruptButton(renderer.container)?.click())

    expect(mocks.interruptAgent).toHaveBeenCalledTimes(1)
    expect(mocks.interruptAgent).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: expect.any(Object) }), "agent_1")
    expect(findInterruptButton(renderer.container)?.disabled).toBe(true)
    expect(renderer.container.textContent).toContain("Stopping…")

    renderer.rerender(interactiveProfile(
      queryClient,
      { emoji: "🌙", text: "Wrapping up" },
    ))
    expect(findInterruptButton(renderer.container)?.disabled).toBe(true)
    expect(renderer.container.textContent).toContain("Stopping…")

    renderer.rerender(interactiveProfile(queryClient, { emoji: "💤", text: "Idle" }))
    expect(findInterruptButton(renderer.container)).toBeNull()

    renderer.rerender(interactiveProfile(
      queryClient,
      { emoji: "⚡", text: "Working on it" },
    ))
    expect(findInterruptButton(renderer.container)?.disabled).toBe(false)
    renderer.unmount()
  })

  it("fails open after 10 seconds while the activity is still running", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderer = render(interactiveProfile(
      queryClient,
      { emoji: "⚡", text: "Working on it" },
    ))
    await act(async () => findInterruptButton(renderer.container)?.click())
    expect(findInterruptButton(renderer.container)?.disabled).toBe(true)

    await act(async () => vi.advanceTimersByTime(9_999))
    expect(findInterruptButton(renderer.container)?.disabled).toBe(true)
    await act(async () => vi.advanceTimersByTime(1))
    expect(findInterruptButton(renderer.container)?.disabled).toBe(false)
    expect(renderer.container.textContent).toContain("Stop")
    renderer.unmount()
  })

  it("shows a shortened owner name with the full accessible name and opens that owner", () => {
    const handle = `${"VeryLongOwner".repeat(4)}#0042`
    const onOpenOwnerProfile = vi.fn()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(createElement(CommunityTestProvider, { client }, createElement(ProfileCard, {
      embedded: true,
      data: { name: "Ren", userId: "agent_1", identity: {
        kind: "bot", ownerProfile: { id: "owner_1", handle }, ownedByViewer: false,
      } },
      x: 0, y: 0, bp: "desktop", onClose: vi.fn(), onOpenOwnerProfile,
    })))
    const owner = view.getByRole("button", { name: `Open owner profile @${handle}` })
    expect(owner).toHaveAccessibleName(`Open owner profile @${handle}`)
    expect(owner).toHaveTextContent(`@${displayOwnerHandle(handle)}`)
    expect(owner).not.toHaveTextContent(`@${handle}`)
    fireEvent.click(owner)
    expect(onOpenOwnerProfile).toHaveBeenCalledExactlyOnceWith({ id: "owner_1", handle })
    view.unmount()
  })

  it("updates the owned BotMarkSticker target when the profile bot changes", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.bots.push({ id: "agent_2", runtime: "claude" })
    const card = (userId: string) => createElement(CommunityTestProvider, { client }, createElement(ProfileCard, {
      embedded: true,
      data: { name: "Ren", userId, identity: {
        kind: "bot", ownerProfile: { id: "owner_1", handle: "Owner#0042" }, ownedByViewer: true,
      } },
      x: 0, y: 0, bp: "desktop", onClose: vi.fn(),
    }))
    const view = render(card("agent_1"))
    expect(view.getByTestId("community-bot-mark-sticker")).toHaveAttribute("data-bot-id", "agent_1")
    view.rerender(card("agent_2"))
    expect(view.getByTestId("community-bot-mark-sticker")).toHaveAttribute("data-bot-id", "agent_2")
    view.unmount()
  })
})

describe("resolveAuditPreviewPlacement", () => {
  const card = {
    top: 300,
    right: 700,
    bottom: 600,
    left: 400,
    width: 300,
    height: 300,
  }
  const preview = { width: 300, height: 160 }

  it("prefers the right side whenever it fits", () => {
    expect(resolveAuditPreviewPlacement({
      card,
      preview,
      viewportWidth: 1200,
      viewportHeight: 900,
    })).toBe("right")
  })

  it("falls back left, then above, then below according to available space", () => {
    expect(resolveAuditPreviewPlacement({
      card: { ...card, left: 500, right: 800 },
      preview,
      viewportWidth: 900,
      viewportHeight: 900,
    })).toBe("left")
    expect(resolveAuditPreviewPlacement({
      card: { ...card, left: 20, right: 320 },
      preview,
      viewportWidth: 620,
      viewportHeight: 900,
    })).toBe("top")
    expect(resolveAuditPreviewPlacement({
      card: { ...card, top: 40, bottom: 340, left: 20, right: 320 },
      preview,
      viewportWidth: 620,
      viewportHeight: 900,
    })).toBe("bottom")
  })
})

describe("resolveProfileBackdropSeed", () => {
  it("uses the stored generated seed so Shuffle changes face and backdrop together", () => {
    expect(resolveProfileBackdropSeed(serializeBeamSeed("shuffle-seed"), "user-id", "Renamed"))
      .toBe("shuffle-seed")
  })

  it("uses the stable identity fallback when no avatar is stored", () => {
    expect(resolveProfileBackdropSeed(null, "user-id", "Renamed"))
      .toBe("user-id")
  })

  it("keeps photo backdrops stable on identity instead of sampling the image", () => {
    expect(resolveProfileBackdropSeed("https://cdn.example.com/photo.png", "user-id", "Renamed"))
      .toBe("user-id")
  })
})

describe("resolveCardStatus — WS overlay wins over row seed", () => {
  it("uses the overlay entry when one exists", () => {
    const out = resolveCardStatus({ statusEmoji: "🎧", statusText: "Vibing" }, "📚", "Reading")
    expect(out).toEqual({ emoji: "🎧", text: "Vibing" })
  })

  it("falls back to the seed when the overlay has no entry", () => {
    const out = resolveCardStatus(undefined, "📚", "Reading")
    expect(out).toEqual({ emoji: "📚", text: "Reading" })
  })

  it("returns nulls when neither overlay nor seed provide a status", () => {
    expect(resolveCardStatus(undefined, undefined, undefined)).toEqual({ emoji: null, text: null })
    expect(resolveCardStatus(undefined, null, null)).toEqual({ emoji: null, text: null })
  })

  it("lets the overlay clear a seed (emoji: null overrides seed emoji)", () => {
    const out = resolveCardStatus({ statusEmoji: null, statusText: null }, "📚", "Reading")
    expect(out).toEqual({ emoji: null, text: null })
  })

  it("resolves emoji and text independently", () => {
    // Overlay carries a text-only status (no emoji). Seed offers an emoji.
    // The overlay's presence — not its individual field values — is what
    // decides the source, so the seed's emoji does NOT leak in.
    const out = resolveCardStatus({ statusEmoji: null, statusText: "AFK" }, "🎧", "Vibing")
    expect(out).toEqual({ emoji: null, text: "AFK" })
  })
})

describe("ProfileCard bio truncation", () => {
  it("clamps long bot/user bios to 4 lines with full-text title tooltip", () => {
    const longBio = "Line one of a very long butler description. ".repeat(12).trim()
    const html = renderProfile({ userId: undefined, about: longBio })
    expect(html).toContain("line-clamp-4")
    expect(html).toContain(`title="${longBio}"`)
  })
})

describe("ProfileCard friend action controls", () => {
  function mountCard(props: Partial<Parameters<typeof ProfileCard>[0]>) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    return render(createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileCard, {
        embedded: true,
        data: { name: "Ren", userId: "user_1", avatar: "R", about: "", mutual: 1 },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => {},
        ...props,
      }),
    ))
  }

  it("renders Add friend for non-friends and calls onAddFriend with userId", () => {
    const onAddFriend = vi.fn()
    const view = mountCard({ friendAction: { status: "none" }, onAddFriend })
    const btn = view.getByTestId("community-profile-add-friend")
    expect(btn).toHaveTextContent("Add friend")
    expect(btn).toBeEnabled()
    fireEvent.click(btn)
    expect(onAddFriend).toHaveBeenCalledExactlyOnceWith("user_1")
  })

  it("disables Add friend while Sending and renders disabled Request sent for outgoing pending", () => {
    const sending = mountCard({ friendAction: { status: "none", pending: true }, onAddFriend: vi.fn() })
    expect(sending.getByTestId("community-profile-add-friend")).toHaveTextContent("Sending…")
    expect(sending.getByTestId("community-profile-add-friend")).toBeDisabled()
    sending.unmount()

    const sent = mountCard({ friendAction: { status: "outgoing", friendshipId: "fr_1" } })
    const sentBtn = sent.getByTestId("community-profile-friend-request-sent")
    expect(sentBtn).toHaveTextContent("Request sent")
    expect(sentBtn).toBeDisabled()
  })

  it("renders Accept friend request for incoming pending and calls onAcceptFriend with friendshipId", () => {
    const onAcceptFriend = vi.fn()
    const view = mountCard({ friendAction: { status: "incoming", friendshipId: "fr_in_1" }, onAcceptFriend })
    const btn = view.getByTestId("community-profile-accept-friend")
    expect(btn).toHaveTextContent("Accept friend request")
    fireEvent.click(btn)
    expect(onAcceptFriend).toHaveBeenCalledExactlyOnceWith("fr_in_1")
  })

  it("hides friend action controls when canMessage or isSelf is true", () => {
    const friendView = mountCard({ canMessage: true, onMessage: vi.fn(), friendAction: { status: "none" }, onAddFriend: vi.fn() })
    expect(friendView.queryByTestId("community-profile-add-friend")).toBeNull()
    friendView.unmount()

    const selfView = mountCard({ isSelf: true, friendAction: { status: "none" }, onAddFriend: vi.fn() })
    expect(selfView.queryByTestId("community-profile-add-friend")).toBeNull()
  })
})

describe("ProfileCard owned-bot botRuntimeById SSOT & Hide My Bots isolation", () => {
  it("shows working + Stop for custom-status owned bot when main works, withholds Stop for clone-only working with idle main, and never leaks botRuntimeById on scoped hidden profiles", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner("owner_1", {
      defaultOptions: { queries: { retry: false } },
    })

    // 1. Custom-status owned bot whose main is working in botRuntimeById (even if presence lagged offline).
    mocks.profile = {
      presence: "offline",
      statusEmoji: "🎨",
      statusText: "Designing",
      kind: "bot",
    }
    runtime.ws.actions.applyBotRuntimeSnapshot([
      { botId: "agent_1", machineId: "m_1", online: true, state: "working", clones: [] },
    ])
    const renderOwnedCard = () => createElement(
      CommunityTestProvider,
      { client, registry, userId: "owner_1", retainOwner: true },
      createElement(ProfileCard, {
        embedded: true,
        data: {
          name: "Ren",
          userId: "agent_1",
          avatar: "R",
          about: "",
          mutual: 0,
          identity: {
            kind: "bot",
            ownerProfile: { id: "owner_1", handle: "Owner#0042" },
            ownedByViewer: true,
          },
        },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => undefined,
      }),
    )
    const view = render(renderOwnedCard())
    expect(view.getByTestId(tid.statusPill)).toHaveTextContent("🎨Designing")
    const stopBtn = findInterruptButton(view.container)
    expect(stopBtn).not.toBeNull()
    fireEvent.click(stopBtn!)
    expect(mocks.interruptAgent).toHaveBeenCalledWith(runtime, "agent_1")
    expect(findInterruptButton(view.container)).toBeDisabled()

    // 2. Idle main + working clone keeps BotMarkSticker active while withholding main Stop
    //    AND immediately clears interruptPending once main stops even though the clone keeps running.
    mocks.profile = {
      presence: "online",
      statusEmoji: "⚡",
      statusText: "Working on it",
      kind: "bot",
    }
    act(() => {
      runtime.ws.actions.applyBotRuntimeSnapshot([
        {
          botId: "agent_1",
          machineId: "m_1",
          online: true,
          state: "idle",
          clones: [{ id: "ch_side_1", purpose: "Task", status: "working", createdAt: "2026-12-28T00:00:00.000Z" }],
        },
      ])
    })
    view.rerender(renderOwnedCard())
    expect(findInterruptButton(view.container)).toBeNull()
    expect(view.getByTestId("community-bot-mark-sticker")).toHaveAttribute("data-active", "true")

    // 2a. Revoking the clone's sidechat flips BotMarkSticker inactive immediately.
    act(() => {
      runtime.ws.actions.revokeChannelAccess(null, "ch_side_1")
    })
    view.rerender(renderOwnedCard())
    expect(view.getByTestId("community-bot-mark-sticker")).toHaveAttribute("data-active", "false")

    // 2b. Hydrated empty botRuntimeById resolves missing owned bot offline despite stale profile presence.
    act(() => {
      runtime.ws.actions.applyBotRuntimeSnapshot([])
    })
    view.rerender(renderOwnedCard())
    expect(findInterruptButton(view.container)).toBeNull()
    expect(view.container.querySelector('[data-presence="online"]')).toBeNull()
    view.unmount()

    // 3. Hide My Bots (scoped hidden profile without botIdentity) MUST fail closed and never leak botRuntimeById.
    mocks.profile = {
      presence: "offline",
      statusEmoji: "☕",
      statusText: "AFK",
      kind: "bot",
    }
    runtime.ws.actions.applyBotRuntimeSnapshot([
      { botId: "agent_1", machineId: "m_1", online: true, state: "working", clones: [] },
    ])
    const hiddenView = render(createElement(
      CommunityTestProvider,
      { client, registry, userId: "owner_1", retainOwner: true },
      createElement(ProfileCard, {
        embedded: true,
        data: {
          name: "Ren",
          userId: "agent_1",
          avatar: "R",
          about: "",
          mutual: 0,
          scoped: true,
          statusEmoji: "☕",
          statusText: "AFK",
        },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => undefined,
      }),
    ))
    expect(findInterruptButton(hiddenView.container)).toBeNull()
    expect(hiddenView.getByTestId(tid.statusPill)).toHaveTextContent("☕AFK")
    expect(hiddenView.container.querySelector('[data-presence="online"]')).toBeNull()
    hiddenView.unmount()
    client.clear()
  })

  it("uses an opaque hover background on the floating self status pill", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileCard, {
        embedded: true,
        data: {
          name: "Ren",
          userId: "user_1",
          avatar: "R",
          about: "",
          mutual: 0,
        },
        x: 0,
        y: 0,
        bp: "desktop",
        onClose: () => undefined,
        isSelf: true,
      }),
    ))
    const statusButton = view.getByRole("button", { name: "Set a status" })
    expect(statusButton).toHaveClass("bg-secondary", "hover:bg-muted")
    expect(statusButton).not.toHaveClass("hover:bg-accent")
    view.unmount()
    queryClient.clear()
  })

  it("P1-1: ProfileCard J24 stop_turn excludes post-turn_interrupt wait from render, handles active clone, and cancels on unmount", async () => {
    vi.useFakeTimers()
    const { BOT_STEER_ACK_EVENT } = await import("@alook/shared/analytics")
    const { captureAnalyticsBeaconEvents, stubFakeRafQueue } = await import("@/test/analytics-test-helpers")
    const { isAnalyticsTimerFetchReady, peekAnalyticsTimerToken } = await import("@/lib/analytics-foundation")
    const { handleBotAuditEvent, handleBotRuntimeUpdate } = await import(
      "@/lib/community/ws/presence-machine-events",
    )
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const raf = stubFakeRafQueue()
    const capture = captureAnalyticsBeaconEvents()
    const { client, registry, runtime } = await createCommunityQueryOwner("owner_1")
    try {
      mocks.bots = [{ id: "agent_1", runtime: "claude" }]
      mocks.interruptAgent.mockReturnValue(true)
      const activeClone = {
        id: "clone_1",
        purpose: "Other task",
        status: "working",
        createdAt: "2027-01-01T00:00:00.000Z",
      }
      runtime.ws.actions.applyBotRuntimeSnapshot([{
        botId: "agent_1",
        online: true,
        state: "working",
        clones: [activeClone],
      } as never])
      const cardEl = createElement(
        CommunityTestProvider,
        { client, registry },
        createElement(ProfileCard, {
          embedded: true,
          data: {
            name: "Ren",
            userId: "agent_1",
            avatar: "R",
            about: "",
            mutual: 0,
            presence: "online",
            identity: { kind: "bot", ownerProfile: { id: "owner_1", handle: "Owner#0001" }, ownedByViewer: true },
          },
          x: 0,
          y: 0,
          bp: "desktop",
          onClose: () => undefined,
        }),
      )
      const view = render(cardEl)
      const stopBtn = findInterruptButton(view.container)
      expect(stopBtn).not.toBeNull()
      await act(async () => { stopBtn!.click() })
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "agent_1")).toBeGreaterThan(0)

      // 150ms later turn_interrupt audit arrives: ProfileCard doesn't re-render yet, so fetch_ready must stay false
      vi.advanceTimersByTime(150)
      act(() => {
        handleBotAuditEvent(
          {
            type: "community:bot.audit_event",
            id: "ae_1",
            botId: "agent_1",
            kind: "turn_interrupt",
            payload: {},
            createdAt: "2027-01-01T00:00:00.000Z",
          },
          { queryClient: client, wsStore: runtime.ws } as never,
        )
      })
      expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "agent_1")).toBe(false)

      // 250ms later main runtime flips idle while clone_1 is STILL working -> ProfileCard re-renders & finishes!
      vi.advanceTimersByTime(250)
      act(() => {
        handleBotRuntimeUpdate(
          {
            type: "community:bot.runtime_update",
            bots: [{ botId: "agent_1", online: true, state: "idle", clones: [activeClone] } as never],
          },
          { queryClient: client, wsStore: runtime.ws } as never,
        )
      })
      raf.flushNext(16)
      raf.flushNext(16)

      const events = await capture.flushAndRead()
      const op = events.find((e) => e.name === BOT_STEER_ACK_EVENT)
      const fetchSpan = events.find((e) => e.name === "ui.span.fetch" && e.surface === BOT_STEER_ACK_EVENT)
      const renderSpan = events.find((e) => e.name === "ui.span.render" && e.surface === BOT_STEER_ACK_EVENT)
      const paintSpan = events.find((e) => e.name === "ui.span.paint_gpu" && e.surface === BOT_STEER_ACK_EVENT)
      expect(op).toEqual(expect.objectContaining({
        surface: "profile_card",
        target: "stop_turn",
        outcome: "ok",
      }))
      expect(fetchSpan?.durationMs).toBe(400)
      expect(renderSpan?.durationMs).toBeLessThan(50)
      expect(paintSpan?.durationMs).toBe(32)

      // Unmounting ProfileCard while a stop_turn timer is pending cancels cleanly with 0 false 10s ack_timeout
      act(() => {
        handleBotRuntimeUpdate(
          {
            type: "community:bot.runtime_update",
            bots: [{ botId: "agent_1", online: true, state: "working", clones: [] } as never],
          },
          { queryClient: client, wsStore: runtime.ws } as never,
        )
      })
      await act(async () => { findInterruptButton(view.container)?.click() })
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "agent_1")).toBeGreaterThan(0)
      view.unmount()
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "agent_1")).toBe(0)
      vi.advanceTimersByTime(15_000)
      expect(await capture.flushAndRead()).toEqual([])
    } finally {
      capture.restore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
      client.clear()
    }
  })
})
