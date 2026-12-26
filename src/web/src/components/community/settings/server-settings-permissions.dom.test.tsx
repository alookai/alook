import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { render, setupUser } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"

vi.mock("./settings-shell.module.css", () => ({ default: { shell: "settings-shell" } }))
vi.mock("@/hooks/community/use-bots", () => ({ useBots: () => ({ bots: [] }) }))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useInvites: () => ({ invites: [], loading: false, isFetching: false, refetch: vi.fn(), data: [], failed: false, refreshFailed: false, observed: true, isCurrentRead: () => true }),
  useServerBans: () => ({ bans: [], loading: false, isFetching: false, refetch: vi.fn(), failed: false, refreshFailed: false, observed: true, isCurrentRead: () => true }),
}))
vi.mock("@/hooks/community/use-notification-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-notification-settings")>()
  return {
    ...actual,
    useBotNotificationSetting: () => ({ data: undefined, isError: false, isLoading: false, confirmed: false }),
    useSetBotNotificationSetting: () => ({ mutate: vi.fn(), isPending: false }),
  }
})

import {
  ServerSettings,
  SettingsMembers,
  SettingsNotifications,
} from "./server-settings"
import { serverNotificationActorDescription } from "./settings-types"

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(CommunityTestProvider, { client }, children)
  }
  return Wrapper
}

function makeEditor() {
  return {
    name: "Acme",
    desc: "Team space",
    setName: vi.fn(),
    setDesc: vi.fn(),
    dirty: false,
    pending: false,
    cancel: vi.fn(),
    save: vi.fn().mockResolvedValue(true),
  }
}

const MEMBERS: Member[] = [
  { id: "m_owner", userId: "u_owner", name: "Owner", discriminator: "0001", avatar: "O", avatarVersion: 0, status: "online", sub: "", role: "owner" },
  { id: "m_admin1", userId: "u_admin1", name: "Admin One", discriminator: "0002", avatar: "A", avatarVersion: 0, status: "online", sub: "", role: "admin" },
  { id: "m_admin2", userId: "u_admin2", name: "Admin Two", discriminator: "0003", avatar: "B", avatarVersion: 0, status: "online", sub: "", role: "admin" },
  { id: "m_member", userId: "u_member", name: "Plain Member", discriminator: "0004", avatar: "P", avatarVersion: 0, status: "online", sub: "", role: "member" },
]

function withVirtualizerHeight<T>(fn: () => T): T {
  const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
  const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
  const origRO = globalThis.ResizeObserver
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 600 })
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 })
  globalThis.ResizeObserver = class {
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(target: Element) {
      this.cb([{ target, contentRect: { width: 480, height: 600 } as DOMRectReadOnly, borderBoxSize: [{ blockSize: 600, inlineSize: 480 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
    }
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver
  try {
    return fn()
  } finally {
    globalThis.ResizeObserver = origRO
    if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight)
    if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight)
  }
}

describe("ServerSettings permissions & notifications split", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("includes personal Notifications and Bot privacy tabs in ServerSettings and gates Danger Zone to Owner only", () => {
    const wrapper = makeWrapper()
    const adminView = render(
      <ServerSettings
        isAdmin
        isOwner={false}
        myRole="admin"
        currentUserId="u_admin1"
        section="overview"
        setSection={vi.fn()}
        onClose={vi.fn()}
        serverId="srv_1"
        serverName="Acme"
        members={MEMBERS}
        onDeleteServer={vi.fn()}
        editor={makeEditor()}
        captureSaveFeedback={() => () => {}}
      />,
      { wrapper },
    )
    expect(adminView.getByText("Admin")).toBeInTheDocument()
    expect(adminView.getByText("Personal")).toBeInTheDocument()
    expect(adminView.getByTestId(tid.settingsTab("notifications"))).toBeInTheDocument()
    expect(adminView.getByTestId(tid.settingsTab("bot-privacy"))).toBeInTheDocument()
    expect(adminView.queryByRole("button", { name: /Delete Server/i })).toBeNull()
    expect(adminView.queryByText("Danger Zone")).toBeNull()
    adminView.unmount()

    const ownerView = render(
      <ServerSettings
        isAdmin
        isOwner
        myRole="owner"
        currentUserId="u_owner"
        section="overview"
        setSection={vi.fn()}
        onClose={vi.fn()}
        serverId="srv_1"
        serverName="Acme"
        members={MEMBERS}
        onDeleteServer={vi.fn()}
        editor={makeEditor()}
        captureSaveFeedback={() => () => {}}
      />,
      { wrapper },
    )
    expect(ownerView.getByTestId(tid.settingsTab("notifications"))).toBeInTheDocument()
    expect(ownerView.getByTestId(tid.settingsTab("bot-privacy"))).toBeInTheDocument()
    expect(ownerView.getByText("Danger Zone")).toBeInTheDocument()
    expect(ownerView.getByRole("button", { name: /Delete Server/i })).toBeInTheDocument()
    const saveRow = ownerView.getByRole("button", { name: "Save changes" }).parentElement!
    expect(saveRow).toHaveClass("justify-end")
    expect(saveRow).not.toHaveClass("justify-start")
    const formSection = saveRow.closest("section")!
    expect(formSection).toHaveClass("space-y-5")
    expect(formSection.parentElement).toHaveClass("space-y-12")
  })

  it("hides role dropdown and remove button for self, owner, and peer admins when viewed by a non-owner admin", () => {
    withVirtualizerHeight(() => {
      const view = render(
        <SettingsMembers
          known
          members={MEMBERS}
          myRole="admin"
          currentUserId="u_admin1"
          onSetRole={vi.fn()}
          onKickMember={vi.fn()}
        />,
      )
      // Only Plain Member should have a remove button (not Owner, not self Admin One, not peer Admin Two).
      expect(view.getAllByRole("button", { name: "Remove member" })).toHaveLength(1)
      // Only Plain Member should have an interactive role trigger button.
      expect(view.queryByRole("button", { name: "Admin" })).toBeNull()
      expect(view.getByRole("button", { name: "Member" })).toBeInTheDocument()
    })
  })

  it("allows the owner to manage both admins and members in SettingsMembers", () => {
    withVirtualizerHeight(() => {
      const view = render(
        <SettingsMembers
          known
          members={MEMBERS}
          myRole="owner"
          currentUserId="u_owner"
          onSetRole={vi.fn()}
          onKickMember={vi.fn()}
        />,
      )
      // Owner can remove Admin One, Admin Two, and Plain Member (3 buttons), never self/Owner.
      expect(view.getAllByRole("button", { name: "Remove member" })).toHaveLength(3)
      expect(view.getAllByRole("button", { name: "Admin" })).toHaveLength(2)
      expect(view.getByRole("button", { name: "Member" })).toBeInTheDocument()
    })
  })

  it("renders actor-scoped SettingsNotifications copy and updates personal notification level", async () => {
    const user = setupUser()
    const onSetLevel = vi.fn()
    expect(serverNotificationActorDescription({ serverName: "Acme", botName: null })).toBe(
      "Only affects your personal alerts in Acme. Does not change your bots or other members.",
    )
    expect(serverNotificationActorDescription({ serverName: "Acme", botName: "Alli" })).toBe(
      "Only affects when Alli wakes up in Acme. Does not change your personal alerts.",
    )
    const view = render(
      <SettingsNotifications
        serverId="srv_1"
        serverName="Acme"
        level="All Messages"
        onSetLevel={onSetLevel}
      />,
      { wrapper: makeWrapper() },
    )
    expect(view.getByText("Only affects your personal alerts in Acme. Does not change your bots or other members.")).toBeInTheDocument()
    await user.click(view.getByRole("radio", { name: /Mentions only/ }))
    expect(onSetLevel).toHaveBeenCalledExactlyOnceWith("Only @mentions")
  })
})
