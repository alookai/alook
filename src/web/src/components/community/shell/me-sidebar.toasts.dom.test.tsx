import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import type { DM } from "@/lib/community/models/people"
import { MeSidebar } from "./me-sidebar"

type DmSidebarCaptured = {
  onTogglePinDm: (dm: DM) => void
}

const mocks = vi.hoisted(() => ({
  toastApiError: vi.fn(),
  pinDmMutate: vi.fn(),
  captured: null as DmSidebarCaptured | null,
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
vi.mock("@/components/community/bots/create-bot-sheet", () => ({ CreateBotSheet: () => null }))
vi.mock("@/components/community/channels/dm/create-group-dm-dialog", () => ({
  CreateGroupDmDialog: () => null,
}))

describe("MeSidebar localized pin error toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.captured = null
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
})
