import type { OpenProfile } from "@/components/community/social/profile-types"
import type { ReactNode } from "react"
import type { UnreadServer, UnreadWorkThread } from "@/lib/community/models/inbox"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, setupUser } from "@/test/react-dom-harness"
import LandingInteractiveShell from "./landing-interactive-shell"
import {
  DEMO_CHANNELS,
  DEMO_MESSAGES,
  DEMO_PROFILES,
  DEMO_SERVERS,
  DEMO_MENTIONS,
  DEMO_UNREADS,
  DEMO_WORK_MESSAGES,
} from "./landing-interactive-shell-data"

const viewport = vi.hoisted(() => ({ breakpoint: "desktop" as "desktop" | "mobile" }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => viewport.breakpoint, useIsMobile: () => viewport.breakpoint === "mobile" }))
vi.mock("@/components/community/shell/community-shell-layout", () => ({ CommunityShellLayout: ({ rail, sidebar, main, userBar, overlays }: Record<string, ReactNode>) => <div>{rail}{sidebar}{main}{userBar}{overlays}</div> }))
vi.mock("@/components/community/shell/inbox/community-inbox-popover", () => ({
  InboxPopover: ({
    unreads,
    unreadWorkThreads = [],
    onOpenChannel,
    onOpenWorkThread,
  }: {
    unreads: UnreadServer[]
    unreadWorkThreads?: UnreadWorkThread[]
    onOpenChannel: (server: UnreadServer, channel: UnreadServer["channels"][number]) => void
    onOpenWorkThread?: (wt: UnreadWorkThread) => void
  }) => (
    <div data-testid="mock-inbox-popover">
      {unreadWorkThreads.map((wt) => (
        <button key={wt.channelId} onClick={() => onOpenWorkThread?.(wt)}>
          work:{wt.title}{wt.needsInput ? " (needs-input)" : ""}
        </button>
      ))}
      {unreads.flatMap((server) => server.channels.map((channel) => (
        <button key={channel.channelId} onClick={() => onOpenChannel(server, channel)}>
          {channel.channelName} {channel.mentionCount}
        </button>
      )))}
    </div>
  ),
}))
vi.mock("@/components/community/shell/user-bar/user-bar", () => ({
  UserBar: ({
    inboxBar,
    inboxOpen,
    onOpenProfile,
    extension,
  }: {
    onOpenProfile: () => void
    extension: { active: string; inbox: ReactNode; profile: ReactNode }
    inboxBar: ReactNode
    inboxOpen: boolean
  }) => (
    <div>
      <button onClick={onOpenProfile}>Profile</button>
      {extension.active === "profile" && extension.profile}
      {inboxBar}
      {inboxOpen && extension.inbox}
    </div>
  ),
}))
vi.mock("@/components/community/messages/composer/composer", () => ({ Composer: ({ onAcceptSend }: { onAcceptSend: (text: string) => boolean }) => <button onClick={() => onAcceptSend("A local test message")}>Send test message</button> }))
vi.mock("@/components/community/messages/list/message-list", () => ({ MessageList: ({ onOpenProfile, messages, unreadCount, onJumpToPresent, typingUsers, onScrollRoot, newDividerBefore }: { onOpenProfile?: OpenProfile; newDividerBefore?: string; onScrollRoot?: (el: HTMLDivElement | null) => void; typingUsers?: string[]; messages: { id: string; content: string }[]; unreadCount?: number; onJumpToPresent?: () => void }) => <div ref={onScrollRoot} data-testid="mock-message-scroll"><button onClick={(event) => onOpenProfile?.("Alli", event, undefined, "demo-alli")}>Open Alli profile</button><span data-testid="new-divider">{newDividerBefore}</span><span data-testid="typing-names">{typingUsers?.join(", ")}</span>{messages.map((message) => <p key={message.id}>{message.content}</p>)}{(unreadCount ?? 0) > 0 && <button onClick={onJumpToPresent}>Catch up {unreadCount}</button>}</div> }))

beforeEach(() => { viewport.breakpoint = "desktop"; vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} }) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe("interactive landing workspace", () => {
  it.each(["mobile", "desktop"] as const)("opens a bot profile with the expected %s companion", async (breakpoint) => {
    viewport.breakpoint = breakpoint
    render(<LandingInteractiveShell />)
    fireEvent.click(screen.getByRole("button", { name: "Open Alli profile" }))
    expect(await screen.findByPlaceholderText("Message @Alli")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Open owner profile/ })).toBeInTheDocument()
    expect(screen.getByText("Bot log")).toBeInTheDocument()
  })

  it("announces readiness even when the hidden frame gets no animation callbacks", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1))
    const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {})
    render(<LandingInteractiveShell />)
    expect(post).toHaveBeenCalledWith({ type: "alook-demo-ready" }, window.location.origin)
  })

  it("has three populated spaces and people sharing agents with different owners", () => {
    expect(DEMO_SERVERS).toHaveLength(3)
    for (const server of DEMO_SERVERS) {
      const groups = DEMO_CHANNELS[server.id]
      expect(groups.some((group) => group.private)).toBe(true)
      expect(groups.some((group) => !group.private)).toBe(true)
      expect(groups.flatMap((group) => group.channels).length).toBeGreaterThanOrEqual(8)
      for (const channel of groups.flatMap((group) => group.channels)) {
        expect(DEMO_MESSAGES[channel.id].length).toBeGreaterThanOrEqual(3)
        for (const message of DEMO_MESSAGES[channel.id]) {
          expect(DEMO_PROFILES.has(message.authorId!)).toBe(true)
        }
      }
    }
    const authors = new Set(DEMO_MESSAGES["demo-general"].map((message) => message.authorId))
    expect([...authors].filter((id) => DEMO_PROFILES.get(id!)?.kind === "human")).toHaveLength(3)
    expect(DEMO_PROFILES.get("demo-maya")?.ownerUserId).toBe("demo-shelly")
    expect(DEMO_PROFILES.get("demo-alli")?.ownerUserId).toBe("demo-gus")
  })

  it("keeps authored timelines ordered and mentions tied to actual requests", () => {
    const ids = new Set<string>()
    for (const rows of Object.values(DEMO_MESSAGES)) {
      rows.forEach((row, index) => {
        expect(ids.has(row.id)).toBe(false)
        ids.add(row.id)
        expect(row.seq).toBe(index + 1)
        if (index > 0) expect(Date.parse(row.createdAt!)).toBeGreaterThan(Date.parse(rows[index - 1].createdAt!))
        expect(row.content).not.toMatch(/sample workspace|try the input|reset when|I’ll pick this up with Tracy/i)
      })
    }
    for (const [channel, ids] of Object.entries(DEMO_MENTIONS)) {
      for (const id of ids) {
        const row = DEMO_MESSAGES[channel].find((row) => row.id === id)
        expect(row?.content).toContain("@Gus#1813")
        expect(DEMO_MESSAGES[channel].slice(-DEMO_UNREADS[channel])).toContain(row)
      }
    }
  })

  it("catches up, reduces the Inbox count, and keeps local messages in their room", async () => {
    render(<LandingInteractiveShell />)
    expect(screen.getByTestId("typing-names")).toHaveTextContent("Alli")
    expect(screen.getByText(/5 unread conversations or requests/)).toBeInTheDocument()
    const divider = screen.getByTestId("new-divider").textContent
    fireEvent.click(screen.getByRole("button", { name: "Catch up 3" }))
    expect(screen.getByTestId("new-divider")).toHaveTextContent(divider!)
    expect(screen.getByText(/4 unread conversations or requests/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Send test message" }))
    expect(await screen.findByText("A local test message")).toBeVisible()
    expect(screen.getByTestId("new-divider")).toHaveTextContent(divider!)
    fireEvent.click(screen.getByRole("button", { name: "design-review" }))
    expect(screen.getByTestId("typing-names")).toBeEmptyDOMElement()
    expect(screen.queryByText("A local test message")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Catch up 2" }))
    expect(screen.getByText(/3 unread conversations or requests/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "general" }))
    expect(screen.getByText("A local test message")).toBeVisible()
    expect(screen.queryByRole("button", { name: "Reset demo" })).toBeNull()
  })

  it("clears the selected room when ordinary scrolling reaches the bottom", () => {
    render(<LandingInteractiveShell />)
    const root = screen.getByTestId("mock-message-scroll")
    Object.defineProperties(root, { clientHeight: { value: 200 }, scrollHeight: { value: 1000 }, scrollTop: { value: 500, writable: true } })
    fireEvent.scroll(root)
    expect(screen.getByText(/5 unread conversations or requests/)).toBeInTheDocument()
    root.scrollTop = 800
    fireEvent.scroll(root)
    expect(screen.getByText(/4 unread conversations or requests/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Catch up 3" })).toBeNull()
  })

  it("opens an Inbox room or Work Thread at the latest messages and clears its unread immediately", async () => {
    render(<LandingInteractiveShell />)
    await setupUser().click(screen.getByTestId("community-inbox-trigger"))
    expect(await screen.findByRole("button", { name: "work:Split welcome flow for mobile (needs-input)" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "design-review 0" }))
    expect(screen.getByText(/4 unread conversations or requests/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Catch up 2" })).toBeNull()
    expect(screen.getByText(DEMO_MESSAGES["demo-design-review"].at(-1)!.content!)).toBeVisible()

    await setupUser().click(screen.getByTestId("community-inbox-trigger"))
    fireEvent.click(await screen.findByRole("button", { name: "work:Clear note field on Add another" }))
    expect(screen.getByTestId("work-threads-sidebar")).toBeVisible()
    expect(screen.getByTestId("work-thread-header-title")).toHaveTextContent("Clear note field on Add another")
    expect(screen.getByText(/3 unread conversations or requests/)).toBeInTheDocument()
  })

  it("opens Workbench from the ServerRail, answers a pending input, and switches back to channels", async () => {
    const user = setupUser()
    render(<LandingInteractiveShell />)
    const workbenchLink = screen.getByTestId("community-server-rail-threads")
    expect(workbenchLink).toBeVisible()
    expect(workbenchLink).toHaveAttribute("aria-label", "Workbench")
    expect(screen.queryByTestId("community-server-rail-threads-needs-input")).toBeNull()
    expect(screen.queryByTestId("community-server-rail-threads-badge")).toBeNull()
    await user.click(workbenchLink)
    expect(screen.getByTestId("work-threads-sidebar")).toBeVisible()
    expect(screen.getByTestId("work-thread-header-title")).toHaveTextContent("Split welcome flow for mobile")
    expect(screen.getByTestId("work-pending-input-card")).toBeVisible()
    expect(screen.getByTestId("work-runtime-trigger")).toBeVisible()
    expect(screen.getByText(DEMO_WORK_MESSAGES["demo-wt-onboarding"]!.at(-1)!.content!)).toBeVisible()

    await user.click(screen.getByTestId("work-pending-option-collapsed"))
    await user.click(screen.getByTestId("work-pending-submit-button"))
    expect(screen.queryByTestId("work-pending-input-card")).toBeNull()
    expect(screen.getByText("Collapsed by default")).toBeVisible()

    await user.click(screen.getByTestId("community-server-icon-demo-studio"))
    expect(screen.queryByTestId("work-threads-sidebar")).toBeNull()
    expect(screen.getByText(DEMO_MESSAGES["demo-general"]![0]!.content!)).toBeVisible()
  })

  it("renders the bottom-left dot-matrix active sessions counter and jumps to bots and Workbench threads", async () => {
    const user = setupUser()
    render(<LandingInteractiveShell />)
    const counter = screen.getByTestId("community-server-rail-active-sessions")
    expect(counter).toHaveAttribute("aria-label", "4 running")
    expect(counter).toHaveAttribute("data-heat-tier", "charged")

    await user.click(counter)
    expect(await screen.findByTestId("community-server-rail-active-sessions-popover")).toBeVisible()
    const threadRow = await screen.findByTestId("community-server-rail-active-sessions-thread-demo-wt-qa")
    await user.click(threadRow)
    expect(screen.queryByTestId("community-server-rail-active-sessions-popover")).toBeNull()
    expect(screen.getByTestId("work-threads-sidebar")).toBeVisible()
    expect(screen.getByTestId("work-thread-header-title")).toHaveTextContent("Verify landing budget and mobile QA")

    await user.click(counter)
    const botRow = await screen.findByTestId("community-server-rail-active-sessions-bot-row-demo-alli")
    await user.click(botRow)
    expect(screen.queryByTestId("community-server-rail-active-sessions-popover")).toBeNull()
    expect(screen.queryByTestId("work-threads-sidebar")).toBeNull()
    expect(screen.getByText(DEMO_MESSAGES["demo-dm-alli"]!.at(-1)!.content!)).toBeVisible()
  })

  it("toggles the user profile cleanly without a legacy running-bots card", async () => {
    render(<LandingInteractiveShell />)
    await setupUser().click(screen.getByRole("button", { name: "Profile" }))
    expect(screen.getByTestId("community-profile-card")).toBeVisible()
    expect(screen.queryByRole("region", { name: "Running bots" })).toBeNull()
    await setupUser().click(screen.getByRole("button", { name: "Profile" }))
    expect(screen.queryByTestId("community-profile-card")).toBeNull()
  })

  it("opens Friends, My Bots and Machines as populated pages", async () => {
    render(<LandingInteractiveShell />)
    fireEvent.click(screen.getAllByRole("link", { name: "Home" })[0])
    expect(await screen.findByPlaceholderText("Search friends", undefined, { timeout: 5_000 })).toBeVisible()
    const alliRow = screen.getByRole("link", { name: "Alli Working on it" })
    expect(alliRow).toHaveTextContent(/^Alli⚡Working on it$/)
    expect(alliRow.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    fireEvent.click(screen.getByRole("link", { name: "My Bots" }))
    expect(screen.getByRole("heading", { name: "My Bots" })).toBeVisible()
    expect(screen.getByRole("button", { name: /Active Bots: 5/ })).toBeVisible()
    fireEvent.click(screen.getByRole("link", { name: "Machines" }))
    expect(screen.getByRole("heading", { name: "Machines" })).toBeVisible()
    expect(screen.getByText("Gus’s MacBook Pro")).toBeVisible()
  })

  it("switches to My Bots Usage tab with deterministic 30d breakdown using Antigravity and zero cursor", async () => {
    const user = setupUser()
    render(<LandingInteractiveShell />)
    await user.click(screen.getAllByRole("link", { name: "Home" })[0])
    await user.click(await screen.findByRole("link", { name: "My Bots" }))
    await user.click(screen.getByRole("tab", { name: "Usage" }))

    const usageOverview = await screen.findByTestId("community-bot-usage-overview", undefined, { timeout: 5_000 })
    expect(usageOverview).toBeVisible()
    expect(usageOverview).toHaveTextContent(/Total usage/i)
    await user.click(screen.getByRole("tab", { name: "By agent" }))
    expect(screen.getByTestId("community-bot-usage-agent-agy")).toHaveTextContent("Antigravity")
    expect(screen.queryByTestId("community-bot-usage-agent-cursor")).toBeNull()
  })

  it("renders Group DMs in Home Contacts and opens Launch Crew with GroupDmAvatar, member count, members list, and messages", async () => {
    const user = setupUser()
    render(<LandingInteractiveShell />)
    await user.click(screen.getAllByRole("link", { name: "Home" })[0])

    const launchCrewRow = await screen.findByRole("link", { name: /Launch Crew/ })
    expect(launchCrewRow).toBeVisible()
    expect(screen.getByRole("link", { name: /Weekend Coffee Map/ })).toBeVisible()
    expect(launchCrewRow.querySelector('[data-slot="group-dm-avatar"]')).not.toBeNull()

    await user.click(launchCrewRow)
    expect(screen.getByTestId("community-group-dm-header-count")).toHaveTextContent("4 / 32")
    expect(screen.getByText(DEMO_MESSAGES["demo-group-launch"]!.at(-1)!.content!)).toBeVisible()
  })
})
