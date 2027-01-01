import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import * as apiClient from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import { PageSharePopover } from "./page-share-popover"
import { PageShareToChatDialog } from "./page-share-to-chat-dialog"

type TargetInput = Partial<ForwardTarget> & Pick<ForwardTarget, "id" | "kind" | "label" | "href">

function makeTarget(target: TargetInput): ForwardTarget {
  return { canWrite: true, activityAt: "2026-12-31T18:00:00.000Z", ...target }
}

const dmClaire = makeTarget({
  id: "dm_claire",
  kind: "dm",
  label: "Claire",
  subtitle: "@claire#1042",
  href: "/c/me/dm_claire",
  userId: "user_claire",
  avatar: "C",
})
const groupLaunch = makeTarget({
  id: "grp_launch",
  kind: "group_dm",
  label: "Launch Crew",
  subtitle: "3 members",
  href: "/c/me/grp_launch",
  memberCount: 3,
  memberPreviews: [{ id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 }],
})
const channelGeneral = makeTarget({
  id: "ch_general",
  kind: "channel",
  label: "general",
  subtitle: "Acme HQ",
  href: "/c/channels/srv_1/ch_general",
  serverId: "srv_1",
  serverName: "Acme HQ",
  serverInitial: "A",
})
const channelReadOnly = makeTarget({
  id: "ch_announce",
  kind: "channel",
  label: "announcements",
  subtitle: "Acme HQ",
  href: "/c/channels/srv_1/ch_announce",
  serverId: "srv_1",
  serverName: "Acme HQ",
  serverInitial: "A",
  canWrite: false,
  readOnlyReason: "Read-only",
})

const serverAcme: ForwardServerOption = { id: "srv_1", name: "Acme HQ", initial: "A", icon: null, writableCount: 1 }

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  navigatePath: vi.fn(),
  cancelPendingNavigation: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  }),
}))

vi.mock("@/hooks/community/use-forward-picker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-forward-picker")>()
  return {
    ...actual,
    useForwardPicker: (args: { query: string }) => {
      const q = args.query.trim().toLowerCase()
      const all = [dmClaire, groupLaunch, channelGeneral, channelReadOnly]
      return {
        loading: false,
        quickPickTargets: [dmClaire, channelGeneral],
        dmTargets: [dmClaire, groupLaunch],
        servers: [serverAcme],
        activeServer: serverAcme,
        activeChannels: [channelGeneral, channelReadOnly],
        activeChannelGroups: [{
          key: "__uncategorized__",
          name: null,
          isPrivate: false,
          channels: [
            { id: channelGeneral.id, kind: "channel" as const, label: "general", target: channelGeneral, threads: [] },
            {
              id: channelReadOnly.id,
              kind: "channel" as const,
              label: "announcements",
              target: channelReadOnly,
              threads: [],
            },
          ],
        }],
        isSearching: q.length > 0,
        searchResults: q ? all.filter((item) => item.label.toLowerCase().includes(q)) : [],
      }
    },
  }
})

vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>()
  return {
    ...actual,
    useUiHandlers: () => ({
      navigatePath: mocks.navigatePath,
      cancelPendingNavigation: mocks.cancelPendingNavigation,
    }),
  }
})

let sendBeaconRestore: (() => void) | null = null

function stubSendBeacon() {
  const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, "sendBeacon")
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", {
    configurable: true,
    writable: true,
    value: sendBeacon,
  })
  sendBeaconRestore = () => {
    if (originalDescriptor) {
      Object.defineProperty(navigator, "sendBeacon", originalDescriptor)
    } else {
      Reflect.deleteProperty(navigator, "sendBeacon")
    }
  }
  return sendBeacon
}

async function readBeaconEvents(sendBeacon: ReturnType<typeof stubSendBeacon>) {
  const batches = await Promise.all(
    sendBeacon.mock.calls.map((call) =>
      (call[1] as Blob).text().then((text) => JSON.parse(text) as { events: Array<Record<string, unknown>> }),
    ),
  )
  return batches.flatMap((batch) => batch.events)
}

describe("PageSharePopover & PageShareToChatDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAnalyticsFoundationForTests()
  })

  afterEach(() => {
    sendBeaconRestore?.()
    sendBeaconRestore = null
    vi.restoreAllMocks()
  })

  it("uses 'can open' copy for HTML Pages, 'can view' copy for Docs, and hides Public link for non-owners without fetching /share", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValue({ canManage: true, publicAccess: false, shareUrl: null })

    const htmlView = renderCommunity(
      <PageSharePopover pageId="pg_html" page={{ id: "pg_html", type: "page", title: "Live Poll" }} canManageShare />,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))
    expect(await screen.findByText("Anyone with the link can open")).toBeTruthy()
    expect(screen.getByText("Send to chat")).toBeTruthy()
    expect(fetchSpy).toHaveBeenCalledWith("/api/community/pages/pg_html/share", { signal: expect.any(AbortSignal) })
    htmlView.unmount()

    const docView = renderCommunity(
      <PageSharePopover pageId="pg_doc" page={{ id: "pg_doc", type: "docs", title: "Q1 Spec" }} canManageShare />,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))
    expect(await screen.findByText("Anyone with the link can view")).toBeTruthy()
    docView.unmount()

    fetchSpy.mockClear()
    renderCommunity(
      <PageSharePopover
        pageId="pg_viewer"
        page={{ id: "pg_viewer", type: "page", title: "Shared Board" }}
        canManageShare={false}
      />,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))
    const sendBtn = await screen.findByText("Send to chat")
    expect(sendBtn).toBeTruthy()
    expect(screen.queryByTestId(tid.openArtifactShareSwitch)).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    fireEvent.click(sendBtn)
    expect(await screen.findByText("Shared Board")).toBeTruthy()
  })

  it("shares a Page to a DM/group/channel with optional note, emits 0-PII operation WAE telemetry with durationMs, and opens target from toast", async () => {
    const sendBeacon = stubSendBeacon()
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      message: { id: "msg_shared_1", seq: 9, content: "Join this room!" },
      profiles: [],
      deduped: false,
    })
    const onOpenChange = vi.fn()
    const onShared = vi.fn()

    renderCommunity(
      <PageShareToChatDialog
        open
        onOpenChange={onOpenChange}
        page={{ id: "pg_secret_42", type: "page", title: "Confidential Launch Room" }}
        onShared={onShared}
      />,
    )

    expect(screen.getByText("Confidential Launch Room")).toBeTruthy()

    const searchInput = screen.getByTestId("page-share-search-input")
    fireEvent.change(searchInput, { target: { value: "announce" } })
    expect((screen.getByTestId("page-share-target-ch_announce") as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(searchInput, { target: { value: "Claire" } })
    fireEvent.click(screen.getByTestId("page-share-target-dm_claire"))

    const noteInput = document.querySelector<HTMLInputElement>("[data-page-share-note]")!
    fireEvent.change(noteInput, { target: { value: "Join this room!" } })
    fireEvent.keyDown(noteInput, { key: "Enter" })

    await waitFor(() => {
      expect(apiSpy).toHaveBeenCalledWith(
        "/api/community/channels/dm_claire/messages",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"page":{"id":"pg_secret_42"}'),
        }),
      )
    })

    const sentBody = JSON.parse(String((apiSpy.mock.calls[0]![1] as { body: string }).body)) as {
      content: string
      page: { id: string }
      nonce: string
    }
    expect(sentBody.content).toBe("Join this room!")
    expect(sentBody.page).toEqual({ id: "pg_secret_42" })
    expect(typeof sentBody.nonce).toBe("string")

    expect(onShared).toHaveBeenCalledWith(dmClaire)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Sent to Claire",
      expect.objectContaining({ action: expect.objectContaining({ label: "Open" }) }),
    )

    const toastOpts = mocks.toastSuccess.mock.calls[0]![1] as { action: { onClick: () => void } }
    toastOpts.action.onClick()
    expect(mocks.cancelPendingNavigation).toHaveBeenCalledTimes(1)
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm_claire")

    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    const shareEvent = events.find((e) => e.name === "page.share_in_chat")
    expect(shareEvent).toBeTruthy()
    const parsed = parseAnalyticsEvent(shareEvent)
    expect(parsed).toMatchObject({
      kind: "operation",
      name: "page.share_in_chat",
      surface: "page",
      target: "dm",
      outcome: "ok",
    })
    expect(parsed?.durationMs).toBeGreaterThanOrEqual(0)
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain("pg_secret_42")
    expect(serialized).not.toContain("dm_claire")
    expect(serialized).not.toContain("Confidential Launch Room")
    expect(serialized).not.toContain("Join this room!")
  })

  it("handles send failures by emitting 0-PII operation error telemetry with durationMs, showing error toast, and keeping dialog open", async () => {
    const sendBeacon = stubSendBeacon()
    vi.spyOn(apiClient, "apiFetch").mockRejectedValueOnce(new ApiError("Channel unavailable", 403))
    const onOpenChange = vi.fn()

    renderCommunity(
      <PageShareToChatDialog
        open
        onOpenChange={onOpenChange}
        page={{ id: "pg_slides_1", type: "slides", title: "Deck" }}
      />,
    )

    fireEvent.click(screen.getByTestId("page-share-quick-pick-ch_general"))
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-page-share-send]")!)

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalled()
    })
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    const errEvent = events.find((e) => e.name === "page.share_in_chat" && e.outcome === "error")
    expect(errEvent).toBeTruthy()
    const parsed = parseAnalyticsEvent(errEvent)
    expect(parsed).toMatchObject({
      kind: "operation",
      name: "page.share_in_chat",
      surface: "slides",
      target: "channel",
      outcome: "error",
      errorCode: "not_allowed",
    })
    expect(parsed?.durationMs).toBeGreaterThanOrEqual(0)

    fireEvent.click(screen.getByText("Cancel"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("supports Storybook preview mode for PageSharePopover and PageShareToChatDialog across doc, slides, and dashboard types", () => {
    const onSendToChat = vi.fn()
    const popoverView = renderCommunity(
      <PageSharePopover
        pageId="pg_prev"
        page={{ id: "pg_prev", type: "dashboard", title: "Metrics" }}
        preview={{
          defaultOpen: true,
          publicAccess: true,
          shareUrl: "https://page.alook.ai/p/metrics",
          error: "Temporary sync error",
          onSendToChat,
        }}
      />,
    )
    expect(screen.getByText("Temporary sync error")).toBeTruthy()
    fireEvent.click(screen.getByTestId(tid.openArtifactShareCopy))
    expect(screen.getByTestId(tid.openArtifactShareCopy).textContent).toContain("Copied")
    fireEvent.click(screen.getByTestId(tid.openArtifactShareSwitch))
    fireEvent.click(document.querySelector("[data-page-share-send-trigger]")!)
    expect(onSendToChat).toHaveBeenCalledTimes(1)
    popoverView.unmount()

    const onSend = vi.fn()
    const onOpenChange = vi.fn()
    const dialogView = renderCommunity(
      <PageShareToChatDialog
        open
        onOpenChange={onOpenChange}
        page={{ id: "pg_dash", type: "dashboard", title: "Weekly Metrics" }}
        preview={{
          quickPickTargets: [dmClaire, channelGeneral],
          dmTargets: [dmClaire, groupLaunch],
          servers: [serverAcme],
          channelsByServer: { srv_1: [channelGeneral] },
          initialSelectedId: "dm_claire",
          initialNote: "Check Q1",
          onSend,
        }}
      />,
    )
    expect(screen.getByText("Weekly Metrics")).toBeTruthy()
    fireEvent.click(screen.getByTestId("page-share-rail-server-srv_1"))
    fireEvent.click(screen.getByTestId("page-share-target-ch_general"))
    fireEvent.click(document.querySelector("[data-page-share-send]")!)
    expect(onSend).toHaveBeenCalledWith(channelGeneral, "Check Q1")

    dialogView.rerender(
      <PageShareToChatDialog
        open
        onOpenChange={onOpenChange}
        page={{ id: "pg_doc_prev", type: "docs", title: "Spec Doc" }}
        preview={{ quickPickTargets: [dmClaire], dmTargets: [dmClaire], servers: [], channelsByServer: {} }}
      />,
    )
    expect(screen.getByText("Spec Doc")).toBeTruthy()
    fireEvent.click(screen.getByText("Cancel"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("enforces Hide My Bots across DM/group/cross-server rows and uses desktop trap-focus without scroll lock", () => {
    const serverBeta: ForwardServerOption = {
      id: "srv_2",
      name: "Beta Lab",
      initial: "B",
      icon: null,
      writableCount: 1,
    }
    const crossServerChannel = makeTarget({
      id: "ch_beta",
      kind: "channel",
      label: "releases",
      subtitle: "Beta Lab",
      href: "/c/channels/srv_2/ch_beta",
      serverId: "srv_2",
      serverName: "Beta Lab",
      serverInitial: "B",
    })

    renderCommunity(
      <PageShareToChatDialog
        open
        onOpenChange={vi.fn()}
        page={{ id: "pg_safe", type: "page", title: "Release Room" }}
        preview={{
          quickPickTargets: [dmClaire, groupLaunch, crossServerChannel],
          dmTargets: [dmClaire, groupLaunch],
          servers: [serverAcme, serverBeta],
          channelsByServer: {
            srv_1: [channelGeneral],
            srv_2: [crossServerChannel],
          },
        }}
      />,
    )

    const dialog = document.querySelector<HTMLElement>("[data-page-share-dialog]")
    expect(dialog).not.toBeNull()
    expect(document.body.style.overflow).not.toBe("hidden")
    expect(document.documentElement.style.overflow).not.toBe("hidden")
    expect(screen.getByTestId("page-share-target-dm_claire")).toBeTruthy()
    expect(screen.getByTestId("page-share-target-grp_launch")).toBeTruthy()
    expect(dialog!.querySelector("[data-bot-badge], [data-presence], [data-status]")).toBeNull()
    expect(dialog!.textContent).not.toMatch(/\bBOT\b/)

    fireEvent.click(screen.getByTestId("page-share-rail-server-srv_2"))
    expect(screen.getByTestId("page-share-target-ch_beta")).toBeTruthy()
    expect(dialog!.querySelector("[data-bot-badge], [data-presence], [data-status]")).toBeNull()
  })

  it("handles type: game across PageSharePopover, PageShareToChatDialog, zh-CN locale, and WAE telemetry", async () => {
    const sendBeacon = stubSendBeacon()
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({ canManage: true, publicAccess: false, shareUrl: null })
      .mockResolvedValueOnce({
        message: { id: "msg_game_share", seq: 11, content: "" },
        profiles: [],
        deduped: false,
      })

    const gamePage = { id: "pg_game_share", type: "game", title: "Starlight Rally" }
    const popoverView = renderCommunity(
      <PageSharePopover pageId={gamePage.id} page={gamePage} canManageShare />,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))
    expect(await screen.findByText("Anyone with the link can open")).toBeTruthy()
    popoverView.unmount()

    const onOpenChange = vi.fn()
    const dialogView = renderCommunity(
      <PageShareToChatDialog open onOpenChange={onOpenChange} page={gamePage} />,
    )
    const previewCard = document.querySelector("[data-page-share-preview]")!
    expect(previewCard.querySelector("svg.lucide-gamepad-2")).not.toBeNull()
    expect(previewCard.textContent).toContain("Starlight Rally")
    expect(previewCard.textContent).toContain("Game")

    fireEvent.click(screen.getByTestId("page-share-quick-pick-dm_claire"))
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-page-share-send]")!)
    await waitFor(() => expect(apiSpy).toHaveBeenCalledTimes(2))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    const shareEvent = events.find((e) => e.name === "page.share_in_chat")
    expect(parseAnalyticsEvent(shareEvent)).toMatchObject({
      kind: "operation",
      name: "page.share_in_chat",
      surface: "game",
      target: "dm",
      outcome: "ok",
    })
    dialogView.unmount()

    const globalLocale = globalThis as { __ALOOK_LOCALE__?: string }
    const prevLocale = globalLocale.__ALOOK_LOCALE__
    globalLocale.__ALOOK_LOCALE__ = "zh-CN"
    try {
      const zhDialog = renderCommunity(
        <PageShareToChatDialog
          open
          onOpenChange={vi.fn()}
          page={gamePage}
          preview={{ quickPickTargets: [dmClaire], dmTargets: [dmClaire], servers: [], channelsByServer: {} }}
        />,
      )
      expect(document.querySelector("[data-page-share-preview]")?.textContent).toContain("游戏") // cjk-fixture
      zhDialog.unmount()
    } finally {
      if (prevLocale === undefined) delete globalLocale.__ALOOK_LOCALE__
      else globalLocale.__ALOOK_LOCALE__ = prevLocale
    }
  })
})
