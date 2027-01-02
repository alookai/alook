import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import type { DM } from "@/lib/community/models/people"
import { MeSidebar } from "./me-sidebar"

type DmSidebarCaptured = {
  onTogglePinDm: (dm: DM) => void
  onCreateGroupDm: () => void
  onNewBot: () => void
}

const mocks = vi.hoisted(() => ({
  toastApiError: vi.fn(),
  pinDmMutate: vi.fn(),
  captured: null as DmSidebarCaptured | null,
  groupDialogProps: null as { onCreated?: (c: { id: string }) => void; onOpenChange?: (open: boolean) => void } | null,
  botSheetProps: null as { onOpenChange?: (open: boolean) => void } | null,
}))

vi.mock("@/lib/api/client", async (orig) => ({
  ...await orig<typeof import("@/lib/api/client")>(),
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => ({
    dms: [],
    isDisplayReady: true,
    isInitialError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({ blocked: [] }),
  useFriendsPresence: () => ({}),
}))
vi.mock("@/hooks/community/use-inbox", () => ({
  useInboxUnreads: () => ({ friendRequests: [] }),
}))
vi.mock("@/hooks/community/mutations/dm", () => ({
  usePinDm: () => ({ mutate: mocks.pinDmMutate }),
}))
vi.mock("@/components/community/channels/dm/dm-sidebar", () => ({
  DmSidebar: (props: DmSidebarCaptured) => {
    mocks.captured = props
    return null
  },
}))
vi.mock("@/components/community/bots/create-bot-sheet", () => ({
  CreateBotSheet: (props: { onOpenChange?: (open: boolean) => void }) => {
    mocks.botSheetProps = props
    return null
  },
}))
vi.mock("@/components/community/channels/dm/create-group-dm-dialog", () => ({
  CreateGroupDmDialog: (props: {
    onCreated?: (c: { id: string }) => void
    onOpenChange?: (open: boolean) => void
  }) => {
    mocks.groupDialogProps = props
    return null
  },
}))

describe("MeSidebar localized pin error toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.captured = null
    mocks.groupDialogProps = null
    mocks.botSheetProps = null
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("emits localized pin and unpin failure toasts for DMs", async () => {
    setLocale("zh-CN", { reload: false })
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const view = render(
      <CommunityTestProvider client={client} registry={registry} userId="viewer" retainOwner>
        <MeSidebar pathname="/c/me" routeCommitted />
      </CommunityTestProvider>,
    )

    const props = mocks.captured!
    expect(props).not.toBeNull()
    const boom = new Error("boom")

    props.onTogglePinDm({ id: "dm1", pinnedAt: null } as DM)
    const pinOpts = mocks.pinDmMutate.mock.calls.at(-1)?.[1] as { onError: (e: unknown) => void }
    pinOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_pin_conversation_failed(),
    )

    props.onTogglePinDm({ id: "dm1", pinnedAt: "2026-01-01T00:00:00Z" } as DM)
    const unpinOpts = mocks.pinDmMutate.mock.calls.at(-1)?.[1] as { onError: (e: unknown) => void }
    unpinOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_unpin_conversation_failed(),
    )

    view.unmount()
  })

  it("lazy-loads CreateGroupDmDialog and CreateBotSheet on demand and handles close/created callbacks", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const view = render(
      <CommunityTestProvider client={client} registry={registry} userId="viewer" retainOwner>
        <MeSidebar pathname="/c/me" routeCommitted />
      </CommunityTestProvider>,
    )

    const props = mocks.captured!
    act(() => { props.onCreateGroupDm() })
    await waitFor(() => expect(mocks.groupDialogProps).not.toBeNull())
    act(() => {
      mocks.groupDialogProps?.onCreated?.({ id: "gdm-1" })
      mocks.groupDialogProps?.onOpenChange?.(false)
    })

    act(() => { props.onNewBot() })
    await waitFor(() => expect(mocks.botSheetProps).not.toBeNull())
    act(() => { mocks.botSheetProps?.onOpenChange?.(false) })

    view.unmount()
  })
})
