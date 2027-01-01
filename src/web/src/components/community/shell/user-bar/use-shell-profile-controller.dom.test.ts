import { createElement } from "react"
import { act, waitFor } from "@/test/react-dom-harness"
import { render as rtlRender } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import { pickMaskedBotStatus } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { peekAnalyticsTimerToken, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { useShellProfileController } from "./use-shell-profile-controller"

const SELF_PROFILE = {
  id: "self",
  name: "Self",
  discriminator: "0001",
  avatar: "S",
  avatarVersion: 0,
  aboutMe: "About",
  bannerColor: null,
  statusEmoji: "🙂",
  statusText: "Here",
}

const mocks = vi.hoisted(() => ({
  pathname: "/c/me/bots",
  search: "",
  friendsLoaded: true,
  friendsList: [{
    id: "remote",
    userId: "remote",
    name: "Remote",
    discriminator: "0001",
    avatar: "R",
    sub: "seed",
  }] as Array<Record<string, unknown>>,
  blockedList: [] as Array<Record<string, unknown>>,
  serverMembers: [{
    id: "remote",
    userId: "remote",
    name: "Remote",
    discriminator: "0001",
    avatar: "R",
    sub: "seed",
  }] as Array<Record<string, unknown>>,
  currentUser: {
    id: "self",
    name: "Self",
    discriminator: "0001",
    email: "self@example.com",
    avatar: "S",
    avatarVersion: 0,
    aboutMe: "About",
    statusEmoji: "🙂",
    statusText: "Here",
  },
  query: vi.fn(),
  createDm: vi.fn(),
  acceptDm: vi.fn(),
  updateProfile: vi.fn(),
  uploadAvatar: vi.fn(),
  beginCommunityProfileSeed: vi.fn(),
  writeCommunityProfilePatches: vi.fn(),
  communityReset: vi.fn(),
  wsReset: vi.fn(),
  streamReset: vi.fn(),
  clearCache: vi.fn(),
  signOut: vi.fn(),
  toast: vi.fn(),
  toastApiError: vi.fn(),
  disposeReconciliation: vi.fn(),
  disposeCoordinator: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", () => ({
  ACCOUNT_DELETED_SIGN_IN_PATH: "/sign-in?account_deleted=1",
  toastApiError: mocks.toastApiError,
  apiFetch: (path: string, options: { method?: string; body?: string }) => Promise.resolve(options?.method === "PATCH" ? mocks.updateProfile(JSON.parse(options.body!)) : mocks.query(path, options)).then((data) => options?.method === "PATCH" ? data : path.startsWith("/api/community/users/search?") ? { users: [], ...data } : ({ id: path.split("/").at(-2), name: "Remote", discriminator: "0001", image: null, avatarVersion: 0, bannerColor: null, aboutMe: "", mutualServers: 0, statusEmoji: null, statusText: null, kind: "human", ...data })),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => mocks.currentUser,
  useOptionalCurrentUserId: () => mocks.currentUser.id,
}))
vi.mock("@/stores/community", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community")>(),
  useCommunityStore: Object.assign(vi.fn(), {
    getState: () => ({ reset: mocks.communityReset }),
  }),
}))
vi.mock("@/stores/community/ws", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community/ws")>(),
  useCommunityWsStore: Object.assign(vi.fn(), {
    getState: () => ({
      reset: mocks.wsReset,
    }),
  }),
}))
vi.mock("@/stores/community/message-stream", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community/message-stream")>(),
  useMessageStreamStore: Object.assign(vi.fn(), {
    getState: () => ({
      resetAll: mocks.streamReset,
    }),
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({
    data: mocks.friendsLoaded ? { ids: mocks.friendsList.map((f) => String(f.userId)) } : undefined,
    friends: mocks.friendsList,
    pending: [],
    blocked: mocks.blockedList,
  }),
}))
vi.mock("@/hooks/community/use-server-members", () => ({
  useServerMembers: () => ({ members: mocks.serverMembers }),
}))
vi.mock("@/hooks/community/mutations", async () => ({
  ...await vi.importActual<typeof import("@/hooks/community/mutations")>("@/hooks/community/mutations"),
  useCreateOrGetDm: () => ({ mutateAsync: mocks.createDm }),
  useUploadUserAvatar: () => ({ mutate: mocks.uploadAvatar }),
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({
  useDmMessageSender: () => ({ accept: mocks.acceptDm }),
}))
vi.mock("@/components/community/social/profile-lookup", async (original) => ({
  ...await original<typeof import("@/components/community/social/profile-lookup")>(),
  resolveProfileContextLabel: () => "Server member",
}))
vi.mock("@/lib/query-persister", () => ({ clearPersistedCache: mocks.clearCache }))
vi.mock("@/lib/community/ws/read-state-reconciliation", () => ({
  disposeAccountReadStateReconciliation: mocks.disposeReconciliation,
}))
vi.mock("@/hooks/community/read-coordinator", () => ({
  disposeReadCoordinator: mocks.disposeCoordinator,
}))
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: async () => ({ data: { user: { id: "self" } }, error: null }) }, signOutWithOrigin: async (assert: () => void, options: unknown) => { assert(); const result = await mocks.signOut(options); assert(); return result } }))

type Result = ReturnType<typeof useShellProfileController>

function Capture({ options, onResult }: {
  options: Parameters<typeof useShellProfileController>[0]
  onResult: (result: Result) => void
}) {
  onResult(useShellProfileController(options))
  return null
}

const realDocument = document
async function renderController(overrides: Partial<Parameters<typeof useShellProfileController>[0]> = {}) {
  const rtlContainer = realDocument.createElement("div")
  const pushed: string[] = []
  const router = {
    captureIntent: () => () => true,
    push: vi.fn((href: string) => { pushed.push(href) }),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }
  const cancelPendingNavigation = vi.fn()
  const { client: queryClient, registry } = await createCommunityQueryOwner("self")
  registry.bindAuthentication(() => "self", () => mocks.clearCache())
  const originalClear = queryClient.clear.bind(queryClient)
  vi.spyOn(queryClient, "clear")
  let current!: Result
  let renderer!: ReturnType<typeof rtlRender>
  const render = () => createElement(Capture, {
    options: {
      router,
      queryClient,
      cancelPendingNavigation,
      view: "server",
      activeServerId: "s1",
      ...overrides,
    } as never,
    onResult: (result) => { current = result },
  })
  await act(async () => {
    renderer = rtlRender(render(), { container: rtlContainer, baseElement: rtlContainer, wrapper: ({ children }) => createElement(CommunityTestProvider, { client: queryClient, registry, userId: "self", retainOwner: true }, children) })
  })
  return {
    get current() { return current },
    renderer,
    router,
    pushed,
    cancelPendingNavigation,
    queryClient,
    registry,
    originalClear,
    rerender: async () => act(async () => renderer.rerender(render())),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

type ControllerHook = Awaited<ReturnType<typeof renderController>>
type ChannelFixtureInput = Parameters<typeof channelResourceFixture>[0]
type ProfilePatchInput = Parameters<typeof writeCommunityProfilePatches>[0][number]
type UserSearchResponse = {
  users: Array<{ id: string; name: string; discriminator: string; image: null; avatarVersion: number }>
}

const NULL_AVATAR = { avatar: null, avatarVersion: 0 }

const makeSearchUser = (
  id: string,
  name: string,
  discriminator: string,
  avatarVersion = 0,
): UserSearchResponse["users"][number] => ({ id, name, discriminator, image: null, avatarVersion })

const makeThreadChannel = (
  id: string,
  parentChannelId: string,
  name: string,
  parentMessageId?: string,
): ChannelFixtureInput => ({
  id, type: "thread", serverId: null, parentChannelId, name, ...(parentMessageId ? { parentMessageId } : {}),
})

function makeBotPatch(
  id: string,
  name: string,
  discriminator: string,
  opts: {
    ownerUserId?: string
    aboutMe?: string
    status?: { statusEmoji: string; statusText: string }
    card?: ProfilePatchInput["card"]
  } = {},
): ProfilePatchInput {
  return {
    id,
    avatar: NULL_AVATAR,
    identityAbout: {
      name,
      discriminator,
      kind: "bot",
      ownerUserId: opts.ownerUserId ?? "u_alice",
      ...(opts.aboutMe !== undefined ? { aboutMe: opts.aboutMe } : {}),
    },
    ...(opts.status ? { status: opts.status } : {}),
    ...(opts.card ? { card: opts.card } : {}),
  }
}

function makeRosterEntry(userId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: userId,
    userId,
    name: "Remote",
    discriminator: "0001",
    avatar: "R",
    sub: "seed",
    ...overrides,
  }
}

function makeProfilePayload(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: "Remote",
    discriminator: "0001",
    image: null,
    avatarVersion: 0,
    bannerColor: null,
    aboutMe: "",
    mutualServers: 0,
    statusEmoji: null,
    statusText: null,
    kind: "human",
    ...overrides,
  }
}

function makeBotProfilePayload(id: string, overrides: Record<string, unknown> = {}) {
  return makeProfilePayload(id, {
    aboutMe: "Own bot bio",
    mutualServers: 1,
    statusEmoji: "🔥",
    statusText: "Working",
    kind: "bot",
    runtime: "claude",
    ownerProfile: { id: "self", handle: "Self#0001" },
    ownedByViewer: true,
    ...overrides,
  })
}

function makeServerPrefs(serverId: string, overrides: Record<string, unknown> = {}) {
  return {
    serverId,
    allowBotInPrivateWithoutOwner: false,
    hideMyBots: true,
    unattendedPrivateChannels: [],
    memberOwnedBotIds: [],
    ...overrides,
  }
}

async function seedChannels(
  registry: ControllerHook["registry"],
  channels: ChannelFixtureInput[],
) {
  await writeCommunityCollectionRows(
    registry,
    "channels",
    channels.map((c) => canonicalChannelRow(channelResourceFixture(c))),
    (row) => row.id,
  )
}

async function openProfileAt(
  hook: ControllerHook,
  name: string,
  opts: {
    discriminator?: string
    userId?: string
    scopeServerId?: string | null
    x?: number
    y?: number
  } = {},
) {
  const coords = { clientX: opts.x ?? 5, clientY: opts.y ?? 6 } as never
  await act(async () => {
    if ("scopeServerId" in opts) {
      hook.current.openProfile(name, coords, opts.discriminator, opts.userId, opts.scopeServerId)
    } else {
      hook.current.openProfile(name, coords, opts.discriminator, opts.userId)
    }
  })
}

const hasQueryCall = (fragment: string) =>
  mocks.query.mock.calls.some(([path]) => String(path).includes(fragment))
const hasQueryPrefix = (prefix: string) =>
  mocks.query.mock.calls.some(([path]) => String(path).startsWith(prefix))

function makeAvatarFile(name = "avatar.png", type = "image/png", body = "image") {
  return new File([body], name, { type })
}

function stubObjectUrl(urlOrFactory: string | (() => string) = "blob:avatar") {
  const createObjectURL = vi.fn(
    typeof urlOrFactory === "function" ? urlOrFactory : () => urlOrFactory,
  )
  const revokeObjectURL = vi.fn()
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL })
  return { createObjectURL, revokeObjectURL }
}

async function uploadAvatarFile(hook: ControllerHook, file = makeAvatarFile()) {
  await act(async () => hook.current.userSettingsProps.onUploadAvatar!(file))
}

function trackCleanupOrder(hook: ControllerHook, opts: { cacheThrows?: boolean; trackCoordinator?: boolean } = {}) {
  const order: string[] = []
  vi.stubGlobal("location", { replace: (href: string) => { order.push(`replace:${href}`) } })
  hook.cancelPendingNavigation.mockImplementation(() => { order.push("cancel") })
  mocks.communityReset.mockImplementation(() => { order.push("community") })
  mocks.wsReset.mockImplementation(() => { order.push("ws") })
  mocks.streamReset.mockImplementation(() => { order.push("stream") })
  if (opts.trackCoordinator) {
    mocks.disposeCoordinator.mockImplementation(() => { order.push("coordinator") })
  }
  mocks.disposeReconciliation.mockImplementation(() => { order.push("reconcile") })
  vi.mocked(hook.queryClient.clear).mockImplementation(() => {
    order.push("query")
    hook.originalClear()
  })
  mocks.clearCache.mockImplementation(async () => {
    order.push("cache")
    if (opts.cacheThrows) throw new Error("cache")
  })
  return order
}

describe("useShellProfileController", () => {
  beforeEach(() => {
    mocks.pathname = "/c/me/bots"
    mocks.search = ""
    mocks.friendsLoaded = true
    mocks.friendsList = [makeRosterEntry("remote")]
    mocks.blockedList = []
    mocks.serverMembers = [makeRosterEntry("remote")]
    for (const mock of Object.values(mocks)) {
      if (typeof mock === "function" && "mockReset" in mock) mock.mockReset()
    }
    mocks.updateProfile.mockResolvedValue({ ...SELF_PROFILE })
    mocks.beginCommunityProfileSeed.mockReturnValue({ registry: "registry", revision: 0 })
    mocks.clearCache.mockResolvedValue(undefined)
    mocks.signOut.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(["cold", "warm", "newer"])("keeps a null handle lookup avatar canonical with mode=%s", async mode => {
    const request = deferred<UserSearchResponse>()
    mocks.query.mockImplementation((path: string) => path.startsWith("/api/community/users/search?") ? request.promise : new Promise(() => {}))
    const hook = await renderController()
    if (mode !== "cold") {
      writeCommunityProfilePatches([{
        id: "lookup",
        identityAbout: { name: "Alice", discriminator: "0042", aboutMe: "Keep complete", bannerColor: "#123456" },
        avatar: { avatar: "old-image", avatarVersion: 2 },
        status: { statusText: "Keep status", statusEmoji: "🙂" },
      }], hook.registry)
    }
    await openProfileAt(hook, "Alice", { discriminator: "0042", x: 4, y: 5 })
    await waitFor(() => expect(hasQueryPrefix("/api/community/users/search?")).toBe(true))
    if (mode === "newer") {
      writeCommunityProfilePatches([{
        id: "lookup",
        identityAbout: { name: "Newer Alice" },
        avatar: { avatar: "newer-image", avatarVersion: 3 },
        status: { statusText: "Newer status" },
      }], hook.registry, { command: true })
    }
    await act(async () => request.resolve({ users: [{ id: "lookup", name: "Alice", discriminator: "0042", image: null, avatarVersion: 2 }] }))
    await waitFor(() => expect(hook.queryClient.getQueryData(["community", "user-search", "Alice#0042"])).toEqual({ ids: ["lookup"], observed: true }))
    expect(hook.registry.collections.profiles.get("lookup")).toMatchObject({
      avatar: mode === "newer" ? "newer-image" : null,
      avatarVersion: mode === "newer" ? 3 : 2,
      name: mode === "newer" ? "Newer Alice" : "Alice",
      discriminator: "0042",
      ...(mode !== "cold"
        ? {
            aboutMe: "Keep complete",
            bannerColor: "#123456",
            statusText: mode === "newer" ? "Newer status" : "Keep status",
          }
        : {}),
    })
    hook.renderer.unmount()
  })

  it.each(["settings=billing", "billing=checkout", "billing=cancel", "billing=portal"])("opens billing settings from %s and clears only billing navigation on close", async (marker) => {
    mocks.search = `${marker}&audit=bot1`
    window.history.replaceState(null, "", `/c/me/bots?${mocks.search}#details`)
    const hook = await renderController()
    expect(hook.current.editingProfile).toBe(true)
    expect(hook.current.userSettingsProps.initialTab).toBe("billing")
    await act(async () => hook.current.userSettingsProps.onClose())
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/c/me/bots?audit=bot1#details")
    expect(hook.router.replace).not.toHaveBeenCalled()
    mocks.search = window.location.search.slice(1)
    await hook.rerender()
    expect(hook.current.editingProfile).toBe(false)
  })

  it("ignores arbitrary billing return values", async () => {
    mocks.search = "billing=success"
    const hook = await renderController()
    expect(hook.current.editingProfile).toBe(false)
    expect(hook.current.userSettingsProps.initialTab).toBe("profile")
  })

  it.each(["settings=billing", "settings=billing&billing=cancel&audit=bot1"])("dismisses the settings dialog through open-change while preserving unrelated navigation (%s)", async (query) => {
    mocks.search = query
    window.history.replaceState(null, "", `/c/me/bots?${query}#details`)
    const hook = await renderController()
    await act(async () => hook.current.onUserSettingsOpenChange(true))
    expect(hook.current.editingProfile).toBe(true)
    expect(window.location.search).toBe(`?${query}`)
    await act(async () => hook.current.onUserSettingsOpenChange(false))
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      query.includes("audit=") ? "/c/me/bots?audit=bot1#details" : "/c/me/bots#details",
    )
    mocks.search = window.location.search.slice(1)
    await hook.rerender()
    expect(hook.current.editingProfile).toBe(false)
    expect(hook.router.push).not.toHaveBeenCalled()
    expect(hook.router.replace).not.toHaveBeenCalled()
  })

  it("guards dirty UserSettings close requests including swipe cancel before discarding", async () => {
    const hook = await renderController()
    await act(async () => hook.current.openUserSettings())
    expect(hook.current.editingProfile).toBe(true)

    await act(async () => hook.current.userSettingsProps.onDirtyChange?.(true))
    const cancel = vi.fn()
    await act(async () => hook.current.onUserSettingsOpenChange(false, { cancel, reason: "swipe" }))
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(hook.current.editingProfile).toBe(true)
    expect(hook.current.userSettingsDiscardDialog?.open).toBe(true)

    await act(async () => hook.current.userSettingsDiscardDialog?.onKeepEditing())
    expect(hook.current.editingProfile).toBe(true)
    expect(hook.current.userSettingsDiscardDialog?.open).toBe(false)

    await act(async () => hook.current.userSettingsProps.onClose())
    expect(hook.current.userSettingsDiscardDialog?.open).toBe(true)
    await act(async () => hook.current.userSettingsDiscardDialog?.onDiscard())
    expect(hook.current.editingProfile).toBe(false)
  })

  it("opens UserSettings directly on a requested tab, resets back to profile on close, and ignores non-string args", async () => {
    const hook = await renderController()
    expect(hook.current.userSettingsProps.initialTab).toBe("profile")

    await act(async () => hook.current.openUserSettings("appearance"))
    expect(hook.current.editingProfile).toBe(true)
    expect(hook.current.userSettingsProps.initialTab).toBe("appearance")

    await act(async () => hook.current.onUserSettingsOpenChange(false))
    expect(hook.current.editingProfile).toBe(false)
    expect(hook.current.userSettingsProps.initialTab).toBe("profile")

    // Reopening on "appearance" after closing lands on "appearance" again.
    await act(async () => hook.current.openUserSettings("appearance"))
    expect(hook.current.editingProfile).toBe(true)
    expect(hook.current.userSettingsProps.initialTab).toBe("appearance")

    // Reopening via bare or event-like call resets to default "profile".
    await act(async () => hook.current.openUserSettings({} as never))
    expect(hook.current.userSettingsProps.initialTab).toBe("profile")

    await act(async () => hook.current.onUserSettingsOpenChange(false))
    expect(hook.current.editingProfile).toBe(false)
  })

  it("opens self synchronously only for the exact target id", async () => {
    const hook = await renderController()
    await openProfileAt(hook, "Self", { userId: "self", x: 2, y: 3 })
    expect(hook.current.profile?.data.userId).toBe("self")
    expect(hook.current.profile?.x).toBe(2)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it("does not infer self from a matching name with a different discriminator", async () => {
    const hook = await renderController()
    await openProfileAt(hook, "Self", { discriminator: "9999", x: 6, y: 7 })
    expect(hook.current.profile).toBeNull()
    expect(mocks.query).toHaveBeenCalledWith("/api/community/users/search?q=Self%239999", expect.anything())
  })

  it("resolves the authenticated complete self handle without using the viewer-excluding search", async () => {
    const hook = await renderController()
    await openProfileAt(hook, "Self", { discriminator: "0001", x: 2, y: 3 })
    expect(hook.current.profile?.data.userId).toBe("self")
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it("does not create a literal card for an unresolved tagged target", async () => {
    mocks.query.mockResolvedValue({ users: [] })
    const hook = await renderController()
    await openProfileAt(hook, "Delivered /Alook", { discriminator: "5620", x: 2, y: 3 })
    await waitFor(() => {
      const state = hook.queryClient.getQueryState(["community", "user-search", "Delivered /Alook#5620"])
      expect(state?.status).toBe("success")
    })
    expect(hook.current.profile).toBeNull()
    expect(mocks.query).toHaveBeenCalledWith(
      `/api/community/users/search?${new URLSearchParams({ q: "Delivered /Alook#5620" })}`,
      expect.anything(),
    )
    expect(hasQueryCall("/profile")).toBe(false)
  })

  it("opens a real uncached handle only after lookup and then hydrates by its canonical id", async () => {
    const lookup = deferred<UserSearchResponse>()
    mocks.query.mockImplementation((path: string) =>
      path.includes("/search?") ? lookup.promise : Promise.resolve({ name: "John Doe", discriminator: "0042" }),
    )
    const hook = await renderController()
    await openProfileAt(hook, "John Doe", { discriminator: "0042", x: 2, y: 3 })
    expect(hook.current.profile).toBeNull()
    expect(mocks.query).toHaveBeenCalledWith("/api/community/users/search?q=John+Doe%230042", expect.anything())
    await act(async () => {
      lookup.resolve({ users: [makeSearchUser("outside", "John Doe", "0042")] })
    })
    await waitFor(() => expect(hook.current.profile?.data.userId).toBe("outside"))
    await waitFor(() => expect(mocks.query).toHaveBeenCalledWith("/api/community/users/outside/profile?serverId=s1", expect.anything()))
    expect(hook.current.profile?.data).not.toHaveProperty("name")
    expect(hook.registry.collections.profiles.get("outside")?.name).toBe("John Doe")
  })

  it("queries a mismatched local tag instead of opening another same-name account", async () => {
    mocks.query.mockImplementation((path: string) => Promise.resolve(path.includes("/search?")
      ? { users: [{ id: "other", name: "Remote", discriminator: "9999", image: null, avatarVersion: 0 }] }
      : { name: "Remote", discriminator: "9999" }))
    const hook = await renderController()
    await openProfileAt(hook, "Remote", { discriminator: "9999", x: 2, y: 3 })
    await waitFor(() => expect(hook.current.profile?.data.userId).toBe("other"))
    expect(mocks.query.mock.calls.some(([path]) => path === "/api/community/users/remote/profile")).toBe(false)
  })

  it.each(["close", "another target"])("keeps a late handle response from reopening or replacing %s", async (action) => {
    const lookup = deferred<UserSearchResponse>()
    mocks.query.mockImplementation((path: string) => path.includes("/search?") ? lookup.promise : Promise.resolve({}))
    const hook = await renderController()
    await openProfileAt(hook, "Outside", { discriminator: "0042", x: 2, y: 3 })
    expect(hook.current.profile).toBeNull()
    if (action === "close") {
      await act(async () => hook.current.closeProfile())
    } else {
      await openProfileAt(hook, "Remote", { userId: "remote", x: 4, y: 5 })
    }
    await act(async () => {
      lookup.resolve({ users: [makeSearchUser("outside", "Outside", "0042")] })
      await lookup.promise
    })
    expect(hook.current.profile?.data.userId ?? null).toBe(action === "close" ? null : "remote")
  })

  it("opens a remote seed before fetch and hydrates only card state", async () => {
    const response = deferred<Record<string, unknown>>()
    mocks.query.mockReturnValue(response.promise)
    const hook = await renderController()
    await openProfileAt(hook, "Remote", { userId: "remote", x: 4, y: 5 })
    expect(hook.current.profile?.data).toMatchObject({ userId: "remote", contextLabel: "Server member" })
    expect(mocks.query).toHaveBeenCalledWith(
      "/api/community/users/remote/profile?serverId=s1",
      expect.objectContaining({ authenticationAccount: "self" }),
    )
    const profileQuery = hook.queryClient.getQueryCache().find({
      queryKey: ["community", "profile", "remote", "s1"],
      exact: true,
    })
    expect((profileQuery?.options as { staleTime?: number } | undefined)?.staleTime).toBe(300_000)

    await act(async () => response.resolve(makeProfilePayload("remote", {
      aboutMe: "hydrated",
      mutualServers: 3,
      discriminator: "1234",
      statusEmoji: "🌱",
      statusText: "Growing",
    })))
    await waitFor(() => expect(hook.current.profile?.data.mutual).toBe(3))
    expect(hook.current.profile?.data).toMatchObject({ mutual: 3, identity: { kind: "human" } })
  })

  it("keeps identity fields out of controller state after an authoritative profile fetch", async () => {
    mocks.query.mockResolvedValue(makeProfilePayload("remote", {
      aboutMe: "hydrated",
      mutualServers: 1,
      discriminator: "1234",
      avatarVersion: 4,
      statusText: "",
    }))
    const hook = await renderController()
    await openProfileAt(hook, "Remote", { userId: "remote", x: 4, y: 5 })
    await waitFor(() => expect(hook.current.profile?.data.mutual).toBe(1))
    expect(hook.current.profile?.data).toMatchObject({
      userId: "remote",
      mutual: 1,
      identity: { kind: "human" },
    })
    expect(hook.current.profile?.data).not.toHaveProperty("avatar")
    expect(hook.current.profile?.data).not.toHaveProperty("name")
  })

  it("keeps open-card state limited to target and context metadata", async () => {
    mocks.query.mockReturnValue(new Promise(() => {}))
    const hook = await renderController()
    await openProfileAt(hook, "Remote", { userId: "remote", x: 4, y: 5 })
    expect(hook.current.profile?.data).toMatchObject({ userId: "remote", contextLabel: "Server member" })
    expect(hook.current.profile?.data).not.toHaveProperty("avatar")
  })

  it("does not let a slow profile response overwrite the next opened card", async () => {
    const first = deferred<Record<string, unknown>>()
    const second = deferred<Record<string, unknown>>()
    mocks.query.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = await renderController()

    await openProfileAt(hook, "Remote", { userId: "remote", x: 4, y: 5 })
    await openProfileAt(hook, "Next", { userId: "next", x: 8, y: 9 })
    await act(async () => second.resolve(makeProfilePayload("next", {
      aboutMe: "next hydrated",
      mutualServers: 1,
      discriminator: "9001",
      statusText: "",
    })))
    await act(async () => first.resolve(makeProfilePayload("remote", {
      aboutMe: "stale response",
      mutualServers: 9,
      statusEmoji: "❌",
      statusText: "stale",
    })))

    await waitFor(() => expect(hook.current.profile?.data.mutual).toBe(1))
    expect(hook.current.profile?.data).toMatchObject({
      userId: "next",
      mutual: 1,
      identity: { kind: "human" },
    })
  })

  it("hydrates bot ownership, swaps to the exact owner, and routes audit preview", async () => {
    mocks.query
      .mockResolvedValueOnce(makeBotProfilePayload("remote", {
        aboutMe: "bot",
        mutualServers: 0,
        discriminator: "1234",
        statusEmoji: null,
        statusText: "",
        ownerProfile: { id: "owner", handle: "Owner#0042" },
        ownedByViewer: false,
      }))
      .mockResolvedValueOnce(makeProfilePayload("owner", {
        aboutMe: "owner",
        discriminator: "0042",
        statusText: "",
      }))
    const hook = await renderController()

    await openProfileAt(hook, "Remote", { userId: "remote", x: 4, y: 5 })
    await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("bot"))
    expect(hook.current.profile?.data.identity).toEqual({
      kind: "bot",
      runtime: "claude",
      ownerProfile: { id: "owner", handle: "Owner#0042" },
      ownedByViewer: false,
    })

    await act(async () => hook.current.openOwnerProfile({ id: "owner", handle: "Owner#0042" }))
    expect(hook.current.profile).toMatchObject({ x: 4, y: 5, data: { userId: "owner" } })
  })

  it("cancels the old navigation when a valid profile DM action starts", async () => {
    const pending = deferred<{ conversation: { id: string } }>()
    mocks.createDm.mockReturnValue(pending.promise)
    const hook = await renderController()
    let completion!: Promise<void>
    act(() => { completion = hook.current.profileMessage("remote", "") })
    expect(hook.cancelPendingNavigation).toHaveBeenCalledOnce()
    expect(hook.cancelPendingNavigation.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.createDm.mock.invocationCallOrder[0]!)
    expect(hook.router.push).not.toHaveBeenCalled()
    await act(async () => { pending.resolve({ conversation: { id: "dm1" } }); await completion })
    expect(hook.router.push).toHaveBeenCalledWith("/c/me/dm1")
    expect(hook.cancelPendingNavigation).toHaveBeenCalledOnce()
  })

  it("passes the captured intent through deferred DM error display within the same view", async () => {
    const hook = await renderController()
    let current = true
    hook.router.captureIntent = () => () => current
    const error = new Error("DM rejected")
    mocks.createDm.mockRejectedValueOnce(error)
    await act(async () => hook.current.profileMessage("remote", ""))
    expect(mocks.toastApiError).toHaveBeenLastCalledWith(error, "Failed to open DM", expect.any(Function))
    const assert = mocks.toastApiError.mock.calls.at(-1)![2] as () => void
    expect(() => assert()).not.toThrow()
    current = false
    expect(() => assert()).toThrow("Retired profile navigation")
    expect(hook.router.push).not.toHaveBeenCalled()
  })

  it("opens empty-text DMs, does not await accepted commits, and blocks rejected sends", async () => {
    mocks.createDm.mockResolvedValue({ conversation: { id: "dm1" } })
    const hook = await renderController()
    await act(async () => hook.current.profileMessage("remote", "   "))
    expect(mocks.acceptDm).not.toHaveBeenCalled()
    expect(hook.pushed).toEqual(["/c/me/dm1"])

    hook.pushed.length = 0
    mocks.acceptDm.mockReturnValue({ accepted: false })
    await act(async () => hook.current.profileMessage("remote", "hello"))
    expect(mocks.toast).toHaveBeenLastCalledWith("Failed to send message")
    expect(hook.pushed).toEqual([])

    const never = new Promise<void>(() => {})
    mocks.acceptDm.mockReturnValue({ accepted: true, committed: never })
    await act(async () => hook.current.profileMessage("remote", "hello"))
    expect(hook.pushed).toEqual(["/c/me/dm1"])
  })

  it("opens and sends via cached active DM with zero POSTs, falls back on hidden DM, and ignores stale miss navigation", async () => {
    const hook = await renderController()
    await act(async () => {
      await seedChannels(hook.registry, [
        { id: "dm-cached", type: "dm", serverId: null, name: null },
        { id: "dm-hidden", type: "dm", serverId: null, name: null },
      ])
      await writeCommunityCollectionRows(
        hook.registry,
        "channelMemberships",
        [
          canonicalChannelMembershipRow("dm-cached", "self", "access", { source: "added" }),
          canonicalChannelMembershipRow("dm-cached", "remote", "access", { source: "added" }),
          canonicalChannelMembershipRow("dm-hidden", "self", "access", { source: "added" }),
          canonicalChannelMembershipRow("dm-hidden", "hidden-peer", "access", { source: "added" }),
        ],
        (row) => row.id,
      )
      hook.queryClient.setQueryData(communityKeys.dms(), { ids: ["dm-cached"] })
    })

    // Cache hit without text -> instant push, 0 POST calls.
    await act(async () => hook.current.profileMessage("remote", ""))
    expect(mocks.createDm).not.toHaveBeenCalled()
    expect(hook.pushed).toEqual(["/c/me/dm-cached"])

    // Cache hit with text -> sends message and pushes with 0 POST /channels calls.
    hook.pushed.length = 0
    mocks.acceptDm.mockReturnValue({ accepted: true, committed: Promise.resolve() })
    await act(async () => hook.current.profileMessage("remote", "hi cached"))
    expect(mocks.createDm).not.toHaveBeenCalled()
    expect(mocks.acceptDm).toHaveBeenCalledWith(expect.objectContaining({ dmId: "dm-cached", content: "hi cached" }))
    expect(hook.pushed).toEqual(["/c/me/dm-cached"])

    // Hidden DM misses cache -> falls back to POST; newer hit supersedes stale miss.
    hook.pushed.length = 0
    const pendingHidden = deferred<{ conversation: { id: string } }>()
    mocks.createDm.mockReturnValueOnce(pendingHidden.promise)
    let staleAttempt!: Promise<void>
    act(() => { staleAttempt = hook.current.profileMessage("hidden-peer", "") })
    expect(mocks.createDm).toHaveBeenCalledExactlyOnceWith({ userId: "hidden-peer", assertActive: expect.any(Function) })

    await act(async () => hook.current.profileMessage("remote", ""))
    expect(hook.pushed).toEqual(["/c/me/dm-cached"])

    await act(async () => {
      pendingHidden.resolve({ conversation: { id: "dm-hidden" } })
      await staleAttempt
    })
    expect(hook.pushed).toEqual(["/c/me/dm-cached"])
  })

  it("seeds canonical mutation responses through the captured request snapshot", async () => {
    const hook = await renderController()
    hook.registry.collections.profiles.utils.writeUpsert({ id: "self", name: "Self", discriminator: "0001", avatar: null, avatarVersion: 0 })

    await act(async () => hook.current.updateOwnStatus("🌱", "Growing"))
    expect(mocks.updateProfile).toHaveBeenLastCalledWith({
      statusEmoji: "🌱",
      statusText: "Growing",
    })
    expect(hook.registry.collections.profiles.get("self")).toMatchObject({ statusEmoji: "🙂", statusText: "Here" })

    await act(async () => hook.current.userSettingsProps.onSave({
      name: "Renamed",
      aboutMe: "Updated",
      statusEmoji: "🚀",
      statusText: "Shipping",
    }))
    expect(mocks.updateProfile).toHaveBeenCalledTimes(2)
    await act(async () => hook.current.userSettingsProps.onSave({ aboutMe: "About only" }))
    expect(mocks.updateProfile).toHaveBeenCalledTimes(3)

    const statusError = new Error("status")
    mocks.updateProfile.mockRejectedValueOnce(statusError)
    await act(async () => hook.current.updateOwnStatus(null, null))
    expect(mocks.toastApiError).toHaveBeenLastCalledWith(statusError, "Failed to update status", expect.any(Function))

    const saveError = new Error("save")
    mocks.updateProfile.mockRejectedValueOnce(saveError)
    await act(async () => { await expect(hook.current.userSettingsProps.onSave({ name: "Broken" })).rejects.toBe(saveError) })
  })

  it("replaces the document after logout cleanup and preserves rejection behavior", async () => {
    const hook = await renderController()
    const order = trackCleanupOrder(hook, { cacheThrows: true })
    const retirementError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    mocks.signOut.mockImplementation(async ({ fetchOptions }) => {
      order.push("signOut")
      await fetchOptions.onSuccess()
      order.push("session-notify")
    })
    await act(async () => hook.current.userSettingsProps.onLogout!())
    expect(retirementError).toHaveBeenCalledWith(
      "Account disk cache retirement failed",
      expect.objectContaining({ message: "cache" }),
    )
    retirementError.mockRestore()
    expect(order).toEqual(["signOut", "session-notify", "query", "cache", "replace:/sign-in?logout=1"])
    expect(hook.router.push).not.toHaveBeenCalled()
    expect(hook.router.replace).not.toHaveBeenCalled()

    order.length = 0
    mocks.clearCache.mockClear()
    mocks.clearCache.mockResolvedValue(undefined)
    mocks.signOut.mockRejectedValue(new Error("auth"))
    hook.renderer.unmount()
    const rejected = await renderController()
    await act(async () => rejected.current.userSettingsProps.onLogout!())
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.any(Error), "Failed to log out", expect.any(Function))
    expect(mocks.clearCache).not.toHaveBeenCalled()
    expect(order.some((entry) => entry.startsWith("replace:"))).toBe(false)
  })

  it("takes unresolved cached logout to the explicit sign-in form without a remote sign-out", async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { replace })
    const hook = await renderController()
    hook.registry.bindAuthentication(() => undefined, async () => { await mocks.clearCache() })
    await act(async () => hook.current.userSettingsProps.onLogout!())
    expect(hook.registry.runtime.lifecycle.get().active).toBe(false)
    expect(mocks.clearCache).toHaveBeenCalledOnce()
    expect(mocks.signOut).not.toHaveBeenCalled()
    expect(replace).toHaveBeenCalledExactlyOnceWith("/sign-in?logout=1")
    expect(hook.router.replace).not.toHaveBeenCalled()
    expect(hook.router.push).not.toHaveBeenCalled()
  })

  it("does not navigate or delete persisted cache when signOut returns an error", async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { replace })
    const error = { message: "Sign out failed", status: 503 }
    mocks.signOut.mockResolvedValue({ error })
    const hook = await renderController()
    await act(async () => hook.current.userSettingsProps.onLogout!())
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.objectContaining({ message: error.message }), "Failed to log out", expect.any(Function))
    expect(mocks.communityReset).not.toHaveBeenCalled()
    expect(hook.queryClient.clear).not.toHaveBeenCalled()
    expect(mocks.clearCache).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(hook.router.push).not.toHaveBeenCalled()
    expect(hook.router.replace).not.toHaveBeenCalled()
  })

  it("uses logout-equivalent local cleanup then replaces into the persistent deletion state", async () => {
    const hook = await renderController()
    const order = trackCleanupOrder(hook, { trackCoordinator: true })

    await act(async () => hook.current.userSettingsProps.onAccountDeleted!())

    expect(order).toEqual(["cancel", "coordinator", "reconcile", "query"])
    expect(hook.registry.runtime.ui.get().currentChannelId).toBeNull()
    expect(hook.registry.runtime.messageStream.get().entries.size).toBe(0)
    expect(mocks.clearCache).not.toHaveBeenCalled()

    expect(hook.router.replace).not.toHaveBeenCalled()
    expect(mocks.signOut).not.toHaveBeenCalled()
  })

  it("starts avatar upload before revoking exactly once without creating detached inputs", async () => {
    const order: string[] = []
    const createElementSpy = vi.spyOn(realDocument, "createElement")
    const { revokeObjectURL } = stubObjectUrl("blob:avatar")
    revokeObjectURL.mockImplementation(() => { order.push("revoke") })
    mocks.uploadAvatar.mockImplementation(() => { order.push("upload") })
    const hook = await renderController()
    createElementSpy.mockClear()
    await uploadAvatarFile(hook)
    expect(createElementSpy).not.toHaveBeenCalledWith("input")
    expect(hook.current.pendingAvatarCrop?.imageSrc).toBe("blob:avatar")
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    await act(async () => hook.current.pendingAvatarCrop?.onCropped(makeAvatarFile("avatar.png", "image/png", "crop")))
    expect(order).toEqual(["upload", "revoke"])
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(hook.current.pendingAvatarCrop).toBeNull()

    const uploadOptions = mocks.uploadAvatar.mock.calls[0]![1]
    await act(async () => uploadOptions.onSuccess({ url: "/avatar.png?v=4", avatarVersion: 4 }))
    expect(mocks.uploadAvatar).toHaveBeenCalledWith(
      expect.objectContaining({ file: expect.any(File), assertActive: expect.any(Function) }),
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    )
    expect(mocks.toast).toHaveBeenLastCalledWith("Avatar updated")

    const uploadError = new Error("upload")
    uploadOptions.onError(uploadError)
    expect(mocks.toastApiError).toHaveBeenLastCalledWith(
      uploadError,
      "Failed to upload avatar",
      expect.any(Function),
    )
  })

  it("survives WS accessEpoch and channelAccessScopes ticks during picking and cropping", async () => {
    const { revokeObjectURL: revoke } = stubObjectUrl("blob:ws-tick")
    const hook = await renderController()

    // WS reconnect / unrelated channel tick before file selection completes
    hook.registry.runtime.ws.actions.revokeServerAccess("unrelated-server")
    hook.registry.runtime.ws.actions.revokeChannelAccess("unrelated-server", "ch-other")

    await uploadAvatarFile(hook)
    expect(hook.current.pendingAvatarCrop?.imageSrc).toBe("blob:ws-tick")

    // WS reconnect + channel scope tick + re-render while ImageCropDialog is open
    hook.registry.runtime.ws.actions.revokeServerAccess("unrelated-server-2")
    hook.registry.runtime.ws.actions.revokeChannelAccess("s1", "ch-unrelated")
    await hook.rerender()
    expect(revoke).not.toHaveBeenCalled()
    expect(hook.current.pendingAvatarCrop?.imageSrc).toBe("blob:ws-tick")

    await act(async () =>
      hook.current.pendingAvatarCrop?.onCropped(makeAvatarFile("avatar.webp", "image/webp", "crop")),
    )
    expect(mocks.uploadAvatar).toHaveBeenCalledOnce()
    const [uploadArgs, uploadOptions] = mocks.uploadAvatar.mock.calls[0]!
    expect(() => uploadArgs.assertActive()).not.toThrow()
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:ws-tick")

    // Another WS tick while upload finishes still allows the success toast
    hook.registry.runtime.ws.actions.revokeServerAccess("unrelated-server-3")
    await act(async () => uploadOptions.onSuccess({ url: "/avatar.png?v=5", avatarVersion: 5 }))
    expect(mocks.toast).toHaveBeenLastCalledWith("Avatar updated")

    // Account switch suppresses any later stale success toast
    mocks.toast.mockClear()
    hook.registry.runtime.ws.actions.activateProfileAccount("other-account")
    await act(async () => uploadOptions.onSuccess({ url: "/avatar.png?v=6", avatarVersion: 6 }))
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it("aborts avatar crop safely on account switch or offline source", async () => {
    const { revokeObjectURL: revoke } = stubObjectUrl("blob:account-switch")
    const hook = await renderController()
    const picked = makeAvatarFile()
    await uploadAvatarFile(hook, picked)
    const crop = hook.current.pendingAvatarCrop!

    hook.registry.runtime.ws.actions.activateProfileAccount("another-user")
    await act(async () => crop.onCropped(makeAvatarFile("avatar.webp", "image/webp", "crop")))
    expect(mocks.uploadAvatar).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:account-switch")
    expect(hook.current.pendingAvatarCrop).toBeNull()

    // Unauthenticated / offline source shows explicit feedback toast instead of silent drop
    mocks.toast.mockClear()
    hook.registry.bindAuthentication(() => null, async () => {})
    await uploadAvatarFile(hook, picked)
    expect(hook.current.pendingAvatarCrop).toBeNull()
    expect(mocks.toast).toHaveBeenLastCalledWith("Reconnect to upload a photo.")

    // Non-AbortError failures from owner checks are never silently swallowed
    await act(async () => {
      hook.registry.bindAuthentication(() => "self", async () => {})
      hook.registry.runtime.ws.actions.activateProfileAccount("self")
    })
    await uploadAvatarFile(hook, picked)
    expect(hook.current.pendingAvatarCrop).not.toBeNull()
    const unexpected = new Error("unexpected ownership failure")
    vi.spyOn(hook.registry, "assertOnlineAccount").mockImplementationOnce(() => { throw unexpected })
    expect(() => {
      hook.current.pendingAvatarCrop!.onCropped(makeAvatarFile("avatar.webp", "image/webp", "crop"))
    }).toThrow("unexpected ownership failure")
  })

  it("retires the original crop across server scopes without granting a new source", async () => {
    let id = 0
    const { revokeObjectURL: revoke } = stubObjectUrl(() => `blob:avatar-${++id}`)
    const options = { activeServerId: "s1" }
    const hook = await renderController(options)
    await uploadAvatarFile(hook)
    const original = hook.current.pendingAvatarCrop!
    options.activeServerId = "s2"
    await hook.rerender()
    expect(hook.current.pendingAvatarCrop).toBeNull()
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:avatar-1")
    await uploadAvatarFile(hook)
    const replacement = hook.current.pendingAvatarCrop!
    await act(async () => {
      original.onCropped(new File(["crop"], "old.png"))
      original.onCancel()
    })
    expect(mocks.uploadAvatar).not.toHaveBeenCalled()
    expect(hook.current.pendingAvatarCrop?.imageSrc).toBe(replacement.imageSrc)
    expect(revoke).toHaveBeenCalledTimes(1)
    await act(async () => replacement.onCropped(new File(["crop"], "new.png")))
    expect(mocks.uploadAvatar).toHaveBeenCalledOnce()
    expect(revoke.mock.calls).toEqual([["blob:avatar-1"], ["blob:avatar-2"]])
  })

  it("an older same-source completion and cancel cannot clear or upload the replacement crop", async () => {
    let id = 0
    const { revokeObjectURL: revoke } = stubObjectUrl(() => `blob:avatar-${++id}`)
    const hook = await renderController()
    await uploadAvatarFile(hook)
    const original = hook.current.pendingAvatarCrop!
    await uploadAvatarFile(hook)
    const replacement = hook.current.pendingAvatarCrop!
    await act(async () => {
      original.onCancel()
      original.onCropped(new File(["old"], "old.png"))
    })
    expect(hook.current.pendingAvatarCrop?.imageSrc).toBe(replacement.imageSrc)
    expect(mocks.uploadAvatar).not.toHaveBeenCalled()
    await act(async () => replacement.onCropped(new File(["new"], "new.png")))
    expect(mocks.uploadAvatar).toHaveBeenCalledOnce()
    expect(revoke.mock.calls).toEqual([["blob:avatar-1"], ["blob:avatar-2"]])
  })

  it("rejects invalid avatar files before object URL creation", async () => {
    const { createObjectURL } = stubObjectUrl("blob:invalid")
    const hook = await renderController()

    await uploadAvatarFile(hook, makeAvatarFile("invalid.txt", "text/plain", "invalid"))
    expect(mocks.toast).toHaveBeenLastCalledWith("Image must be PNG, JPEG, or WebP")
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(hook.current.pendingAvatarCrop).toBeNull()
  })

  it("cancels avatar crop with one revoke and no upload", async () => {
    const { revokeObjectURL } = stubObjectUrl("blob:cancel")
    const hook = await renderController()

    await uploadAvatarFile(hook)
    await act(async () => hook.current.pendingAvatarCrop?.onCancel())

    expect(mocks.uploadAvatar).not.toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:cancel")
    expect(hook.current.pendingAvatarCrop).toBeNull()
  })

  it("enables Group DM and side-thread hidden preview for own bots while excluding 1:1 DMs and Home", async () => {
    mocks.friendsList = [
      makeRosterEntry("bot_own", {
        id: "self-bot:bot_own", name: "Helper", discriminator: "4242", avatar: "H", sub: "",
      }),
      makeRosterEntry("bot_friend", {
        id: "rel-bot-friend", name: "Buddy", discriminator: "7777", avatar: "B", sub: "",
      }),
    ]
    const ownedBotProfile = makeBotProfilePayload("bot_own", { name: "Helper", discriminator: "4242" })
    const friendBotProfile = makeBotProfilePayload("bot_friend", {
      name: "Buddy",
      discriminator: "7777",
      aboutMe: "Friend bot bio",
      statusEmoji: "✨",
      statusText: "Helping",
      runtime: "codex",
      ownerProfile: { id: "other_owner", handle: "Other#0002" },
      ownedByViewer: false,
    })
    mocks.query.mockImplementation((path: string) => {
      if (path.includes("/bot_own/profile")) return ownedBotProfile
      if (path.includes("/bot_friend/profile")) return friendBotProfile
      return makeProfilePayload("human_1", { name: "Alice", discriminator: "0003", aboutMe: "Human" })
    })

    mocks.pathname = "/c/me/grp_1"
    const hook = await renderController({ view: "dm", activeServerId: undefined })
    await act(async () => {
      await seedChannels(hook.registry, [
        { id: "grp_1", type: "group_dm", serverId: null, name: "Crew" },
        makeThreadChannel("grp_th_1", "grp_1", "Side topic", "m_1"),
        { id: "dm_1", type: "dm", serverId: null, name: null },
        makeThreadChannel("dm_th_1", "dm_1", "1:1 sidechat", "m_2"),
      ])
    })

    // 1. Main Group DM: own bot -> hiddenScope "group" + deterministic pickMaskedBotStatus, 0 /my-preferences calls
    await openProfileAt(hook, "Helper", { userId: "bot_own" })
    await waitFor(() => expect(hook.current.profileHiddenScope).toBe("group"))
    const expected = pickMaskedBotStatus("bot_own")
    expect(hook.current.profileMaskedStatus).toEqual({
      emoji: expected.statusEmoji,
      text: expected.statusText,
    })
    expect(hasQueryCall("/my-preferences")).toBe(false)

    // Non-owned bot, human, and self in Group DM -> null
    await openProfileAt(hook, "Buddy", { userId: "bot_friend" })
    await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("bot"))
    expect(hook.current.profileHiddenScope).toBeNull()
    expect(hook.current.profileMaskedStatus).toBeNull()

    await openProfileAt(hook, "Self", { userId: "self" })
    expect(hook.current.profileHiddenScope).toBeNull()

    // 2. Group DM side-thread: own bot -> hiddenScope "group", 0 /my-preferences calls
    mocks.pathname = "/c/me/grp_th_1"
    await hook.rerender()
    await openProfileAt(hook, "Helper", { userId: "bot_own" })
    await waitFor(() => expect(hook.current.profileHiddenScope).toBe("group"))
    expect(hook.current.profileMaskedStatus).toEqual({
      emoji: expected.statusEmoji,
      text: expected.statusText,
    })
    expect(hasQueryCall("/my-preferences")).toBe(false)

    // 3. 1:1 DM, 1:1 sidechat, and Home / Friends: strictly excluded
    for (const excludedPath of ["/c/me/dm_1", "/c/me/dm_th_1", "/c/me/friends"]) {
      mocks.pathname = excludedPath
      await hook.rerender()
      expect(hook.current.profileHiddenScope).toBeNull()
      expect(hook.current.profileMaskedStatus).toBeNull()
    }

    hook.renderer.unmount()
  })

  it("preserves server hidden preview parity with member masked status and fallback", async () => {
    const botMember = (statusEmoji: string | null, statusText: string | null) =>
      makeRosterEntry("bot_own", {
        id: "m_bot_own",
        name: "Helper",
        discriminator: "4242",
        avatar: "H",
        sub: "",
        statusEmoji,
        statusText,
      })
    mocks.serverMembers = [botMember("🦥", "Chillin'")]
    mocks.query.mockImplementation((path: string) =>
      path.includes("/my-preferences")
        ? makeServerPrefs("s1", { memberOwnedBotIds: ["bot_own"] })
        : makeBotProfilePayload("bot_own", { name: "Helper", discriminator: "4242" }),
    )
    mocks.pathname = "/c/channels/s1/c1"
    const hook = await renderController({ view: "server", activeServerId: "s1" })
    await openProfileAt(hook, "Helper", { userId: "bot_own" })
    await waitFor(() => expect(hook.current.profileHiddenScope).toBe("server"))
    expect(hook.current.profileMaskedStatus).toEqual({ emoji: "🦥", text: "Chillin'" })

    // Handles emoji-only and text-only masked server member statuses
    mocks.serverMembers = [botMember(null, "Busy")]
    await hook.rerender()
    expect(hook.current.profileMaskedStatus).toEqual({ emoji: null, text: "Busy" })

    mocks.serverMembers = [botMember("🦥", null)]
    await hook.rerender()
    expect(hook.current.profileMaskedStatus).toEqual({ emoji: "🦥", text: null })

    // Falls back to deterministic pickMaskedBotStatus when member row has no masked status
    mocks.serverMembers = []
    await hook.rerender()
    const expected = pickMaskedBotStatus("bot_own")
    expect(hook.current.profileMaskedStatus).toEqual({
      emoji: expected.statusEmoji,
      text: expected.statusText,
    })

    // Unhidden server disables preview
    await act(async () => {
      hook.queryClient.setQueryData(
        communityKeys.serverMyPreferences("s1"),
        makeServerPrefs("s1", { hideMyBots: false, memberOwnedBotIds: ["bot_own"] }),
      )
    })
    await waitFor(() => expect(hook.current.profileHiddenScope).toBeNull())
    expect(hook.current.profileMaskedStatus).toBeNull()
    hook.renderer.unmount()
  })

  const assertMaskedProfile = (data: unknown, userId: string, kind?: "human") => {
    expect(data).toMatchObject({
      userId, scoped: true, mutual: 0, about: "", statusEmoji: null, statusText: null,
      identity: kind ? { kind } : undefined,
    })
  }

  it(
    "R5-P0-3: Group DM and side-thread profile cards stay fail-closed for non-friend bots even with global bot cache",
    async () => {
      mocks.friendsLoaded = false
      mocks.friendsList = []
      mocks.blockedList = []
      mocks.pathname = "/c/me/grp_1"
      const hook = await renderController({ view: "dm", activeServerId: undefined })
      try {
        await act(async () => {
          await seedChannels(hook.registry, [
            { id: "grp_1", type: "group_dm", serverId: null, name: "Crew" },
            makeThreadChannel("grp_th_1", "grp_1", "Side topic", "m_1"),
          ])
          writeCommunityProfilePatches([makeBotPatch("bot_stranger", "StealthBot", "8888", {
            aboutMe: "secret bot bio",
            status: { statusEmoji: "⚡", statusText: "Working" },
            card: { mutualServers: 2, ownerHandle: "Alice#0001", ownedByViewer: false, botRuntime: "claude" },
          })], hook.registry)
        })

        // 1. Before friends loads (!relationshipKnown): fail-closed, identity undefined, zero /profile fetch.
        await openProfileAt(hook, "StealthBot", { discriminator: "8888", userId: "bot_stranger" })
        assertMaskedProfile(hook.current.profile?.data, "bot_stranger")
        expect(hasQueryCall("/bot_stranger/profile")).toBe(false)

        // 2. Once friends loads and bot_stranger is NOT a friend: masked human card, zero /profile fetch.
        mocks.friendsLoaded = true
        await hook.rerender()
        assertMaskedProfile(hook.current.profile?.data, "bot_stranger", "human")
        expect(hasQueryCall("/bot_stranger/profile")).toBe(false)

        // 3. Inside a Group DM side-thread with a blocked bot: still fail-closed human card, zero /profile fetch.
        mocks.pathname = "/c/me/grp_th_1"
        mocks.blockedList = [{ id: "blocked:bot_stranger", userId: "bot_stranger", name: "StealthBot" }]
        await hook.rerender()
        assertMaskedProfile(hook.current.profile?.data, "bot_stranger", "human")
        expect(hasQueryCall("/bot_stranger/profile")).toBe(false)
      } finally {
        hook.renderer.unmount()
      }
    },
  )

  it(
    "R5-R2 P0-A & P1-A: cold Group DM side-thread without parent stays fail-closed while own bot loads via ownerUserId",
    async () => {
      mocks.friendsLoaded = false
      mocks.friendsList = []
      mocks.blockedList = []
      mocks.pathname = "/c/me/grp_cold_th"
      mocks.query.mockImplementation((path: string) =>
        path.includes("/bot_own_cold/profile")
          ? makeBotProfilePayload("bot_own_cold", {
              name: "OwnCold", discriminator: "4242", aboutMe: "Own bio", statusEmoji: null, statusText: null,
            })
          : { id: "other", kind: "bot" },
      )
      const hook = await renderController({ view: "dm", activeServerId: undefined })
      try {
        await act(async () => {
          await seedChannels(hook.registry, [
            makeThreadChannel("grp_cold_th", "grp_unloaded_parent", "Deep link thread", "m_1"),
          ])
          writeCommunityProfilePatches([
            makeBotPatch("bot_ext_cold", "ExtCold", "7777", {
              aboutMe: "secret", status: { statusEmoji: "⚡", statusText: "Working" },
            }),
            makeBotPatch("bot_own_cold", "OwnCold", "4242", { ownerUserId: "self" }),
          ], hook.registry)
        })

        // P0-A: Non-friend bot on cold DM thread without parent channel stays fail-closed, 0 /profile fetch.
        await openProfileAt(hook, "ExtCold", { discriminator: "7777", userId: "bot_ext_cold" })
        assertMaskedProfile(hook.current.profile?.data, "bot_ext_cold")
        expect(hasQueryCall("/bot_ext_cold/profile")).toBe(false)

        // P1-A: Viewer's own bot (ownerUserId === "self", no ownedByViewer yet, friends unloaded) is NOT hidden.
        await openProfileAt(hook, "OwnCold", { discriminator: "4242", userId: "bot_own_cold" })
        await waitFor(() => expect(hasQueryCall("/bot_own_cold/profile")).toBe(true))
        await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("bot"))
      } finally {
        hook.renderer.unmount()
      }
    },
  )

  it.each([
    { name: "server-hide-my-bots", view: "server" as const, serverId: "s1", path: "/c/channels/s1/c1" },
    { name: "group-dm", view: "dm" as const, serverId: undefined, path: "/c/me/grp_m" },
    { name: "group-dm-cold-parent-thread", view: "dm" as const, serverId: undefined, path: "/c/me/grp_m_cold_th" },
    { name: "one-to-one-dm-unfriended", view: "dm" as const, serverId: undefined, path: "/c/me/dm_unfr_m" },
  ])(
    "#541 Item 3 matrix ($name): zero bot leakage for hiddenBot/unfriendedBot while ownBot & friend human stay intact",
    async ({ view, serverId, path }) => {
      mocks.friendsLoaded = true
      mocks.friendsList = [{ id: "fr_u_human", userId: "u_human", name: "RealHuman", discriminator: "3333" }]
      mocks.blockedList = [{ id: "blocked:b_unfriended", userId: "b_unfriended", name: "UnfriendedBot" }]
      mocks.pathname = path
      mocks.query.mockImplementation((reqPath: string) => {
        if (reqPath.includes("/b_own/profile")) {
          return makeBotProfilePayload("b_own", {
            name: "OwnBot", discriminator: "2222", aboutMe: "own bio",
            statusEmoji: null, statusText: null, runtime: "codex",
          })
        }
        if (reqPath.includes("/u_human/profile")) {
          return makeProfilePayload("u_human", {
            name: "RealHuman", discriminator: "3333", aboutMe: "Human bio", mutualServers: 1,
            statusEmoji: "🏖️", statusText: "Vacation",
          })
        }
        if (reqPath.includes("serverId=s1")) {
          return makeProfilePayload(reqPath.split("/").at(-2)?.split("?")[0] ?? "b_hidden", {
            name: "Masked", discriminator: "1111",
          })
        }
        return makeBotProfilePayload("leaked", {
          name: "Leaked", discriminator: "9999", aboutMe: "SECRET", mutualServers: 2, statusEmoji: "⚡",
          ownerProfile: { id: "u_alice", handle: "Alice#0001" }, ownedByViewer: false,
        })
      })

      const hook = await renderController({ view, activeServerId: serverId })
      try {
        await act(async () => {
          await seedChannels(hook.registry, [
            { id: "grp_m", type: "group_dm", serverId: null, name: "M" },
            { id: "grp_m_cold_th", type: "thread", serverId: null, parentChannelId: "grp_unloaded", name: "ColdTh" },
            { id: "dm_unfr_m", type: "dm", serverId: null, name: null },
          ])
          writeCommunityProfilePatches([
            makeBotPatch("b_hidden", "HiddenBot", "1111", {
              aboutMe: "SECRET", status: { statusEmoji: "⚡", statusText: "Working" },
              card: { mutualServers: 2, ownerHandle: "Alice#0001", ownedByViewer: false, botRuntime: "claude" },
            }),
            makeBotPatch("b_unfriended", "UnfriendedBot", "4444", {
              ownerUserId: "u_bob", aboutMe: "SECRET", status: { statusEmoji: "⚡", statusText: "Working" },
              card: { mutualServers: 1, ownerHandle: "Bob#0002", ownedByViewer: false, botRuntime: "claude" },
            }),
            makeBotPatch("b_own", "OwnBot", "2222", { ownerUserId: "self" }),
            {
              id: "u_human", avatar: NULL_AVATAR, status: { statusEmoji: "🏖️", statusText: "Vacation" },
              identityAbout: { name: "RealHuman", discriminator: "3333", aboutMe: "Human bio", kind: "human" },
            },
          ], hook.registry)
        })

        for (const uid of ["b_hidden", "b_unfriended"]) {
          await openProfileAt(hook, uid, { userId: uid })
          await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("human"))
          assertMaskedProfile(hook.current.profile?.data, uid, "human")
          if (!serverId) {
            expect(hasQueryCall(`/${uid}/profile`)).toBe(false)
          }
        }

        await openProfileAt(hook, "OwnBot", { discriminator: "2222", userId: "b_own" })
        await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("bot"))
        expect(hook.current.profile?.data).toMatchObject({
          userId: "b_own", identity: { kind: "bot", ownedByViewer: true, runtime: "codex" },
          ...(serverId ? { scoped: true, about: "own bio" } : {}),
        })
        if (!serverId) {
          expect(hook.current.profile?.data.scoped).toBeUndefined()
          expect(hook.registry.collections.profiles.get("b_own")?.aboutMe).toBe("own bio")
        }

        await openProfileAt(hook, "RealHuman", { discriminator: "3333", userId: "u_human" })
        await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("human"))
        if (serverId) {
          expect(hook.current.profile?.data).toMatchObject({
            userId: "u_human", scoped: true, about: "Human bio", statusEmoji: "🏖️", statusText: "Vacation",
            identity: { kind: "human" },
          })
        } else {
          expect(hook.current.profile?.data.scoped).toBeUndefined()
          expect(hook.current.profile?.data.about).toBeUndefined()
          expect(hook.registry.collections.profiles.get("u_human")).toMatchObject({
            aboutMe: "Human bio", statusEmoji: "🏖️", statusText: "Vacation", kind: "human",
          })
        }
      } finally {
        hook.renderer.unmount()
      }
    },
  )

  it(
    "R6 B-P1-1: enforces hideNonServerProfile on /c/me/friends and respects explicit scopeServerId override",
    async () => {
      const seedNonFriendBot = (registry: ControllerHook["registry"]) =>
        writeCommunityProfilePatches([makeBotPatch("bot_nonfriend", "ExtBot", "1111", {
          ownerUserId: "u_other", aboutMe: "secret", status: { statusEmoji: "⚡", statusText: "Working" },
        })], registry)

      mocks.pathname = "/c/me/friends"
      mocks.friendsLoaded = true
      mocks.friendsList = []
      const hook = await renderController({ view: "dm", activeServerId: undefined })
      await act(async () => { seedNonFriendBot(hook.registry) })

      // 1. On /c/me/friends (activeDmId undefined, !profileServerId), non-friend non-owner bot stays fail-closed.
      await openProfileAt(hook, "ExtBot", { discriminator: "1111", userId: "bot_nonfriend", x: 1, y: 1 })
      assertMaskedProfile(hook.current.profile?.data, "bot_nonfriend", "human")
      expect(hasQueryCall("/bot_nonfriend/profile")).toBe(false)
      hook.renderer.unmount()

      // 2. On server route (activeServerId: "s1"), opening an Inbox DM profile with scopeServerId: null
      // MUST NOT borrow activeServerId="s1" and enforces hideNonServerProfile; scopeServerId: "s2" scopes to s2.
      mocks.pathname = "/c/channels/s1/c1"
      mocks.query.mockClear()
      mocks.query.mockResolvedValue({ id: "bot_nonfriend", name: "ExtBot", discriminator: "1111", kind: "bot" })
      const srvHook = await renderController({ view: "server", activeServerId: "s1" })
      await act(async () => { seedNonFriendBot(srvHook.registry) })
      await openProfileAt(srvHook, "ExtBot", {
        discriminator: "1111", userId: "bot_nonfriend", scopeServerId: null, x: 2, y: 2,
      })
      assertMaskedProfile(srvHook.current.profile?.data, "bot_nonfriend", "human")
      expect(hasQueryCall("serverId=s1")).toBe(false)

      await openProfileAt(srvHook, "ExtBot", {
        discriminator: "1111", userId: "bot_nonfriend", scopeServerId: "s2", x: 3, y: 3,
      })
      await waitFor(() => expect(hasQueryCall("/bot_nonfriend/profile?serverId=s2")).toBe(true))
      srvHook.renderer.unmount()
    },
  )

  it(
    "reveals own hidden bot on frame 0 in a server, fetches /my-preferences in parallel, and honors scopedCard",
    async () => {
      mocks.pathname = "/c/channels/s1/c1"
      mocks.serverMembers = [makeRosterEntry("bot_own_fast", {
        id: "m_bot_own_fast", name: "FastBot", discriminator: "6011", avatar: "F", sub: "",
        statusEmoji: "🦥", statusText: "Chillin'",
      })]
      const pendingProfile = deferred<Record<string, unknown>>()
      mocks.query.mockImplementation((path: string) => {
        if (path.includes("/my-preferences")) return makeServerPrefs("s1", { memberOwnedBotIds: ["bot_own_fast"] })
        if (path.includes("/bot_own_fast/profile")) return pendingProfile.promise
        return {}
      })

      const hook = await renderController({ view: "server", activeServerId: "s1" })
      try {
        await act(async () => {
          writeCommunityProfilePatches([makeBotPatch("bot_own_fast", "FastBot", "6011", {
            ownerUserId: "self",
            aboutMe: "Own bot bio",
            status: { statusEmoji: "🔥", statusText: "Working" },
            card: { mutualServers: 2, botRuntime: "claude" },
          })], hook.registry)
        })

        await openProfileAt(hook, "FastBot", { discriminator: "6011", userId: "bot_own_fast" })

        // Frame 0 while /profile is still unresolved: real bot identity & metadata (no masked status flash).
        expect(hook.current.profile?.data).toMatchObject({
          userId: "bot_own_fast", scoped: true, mutual: 2, about: "Own bot bio",
          statusEmoji: "🔥", statusText: "Working",
          identity: {
            kind: "bot", runtime: "claude", ownerProfile: { id: "self", handle: "Self#0001" }, ownedByViewer: true,
          },
        })

        // /my-preferences runs in parallel with pending /profile (no serial waterfall).
        await waitFor(() => expect(hook.current.profileHiddenScope).toBe("server"))
        expect(hook.current.profileMaskedStatus).toEqual({ emoji: "🦥", text: "Chillin'" })
        expect(hasQueryCall("/servers/s1/my-preferences")).toBe(true)

        // Falls back to plain owner name when currentUser.discriminator is absent before /profile settles.
        const savedDiscriminator = mocks.currentUser.discriminator
        try {
          mocks.currentUser = { ...mocks.currentUser, discriminator: "" }
          await hook.rerender()
          expect(hook.current.profile?.data.identity).toMatchObject({
            kind: "bot", ownerProfile: { id: "self", handle: "Self" }, ownedByViewer: true,
          })
        } finally {
          mocks.currentUser = { ...mocks.currentUser, discriminator: savedDiscriminator }
          await hook.rerender()
        }

        // When server later resolves with human (e.g. bot deleted/revoked), scopedCard takes precedence.
        await act(async () => {
          pendingProfile.resolve(makeProfilePayload("bot_own_fast", { name: "FastBot", discriminator: "6011" }))
          await pendingProfile.promise
        })
        await waitFor(() => expect(hook.current.profile?.data.identity?.kind).toBe("human"))
        assertMaskedProfile(hook.current.profile?.data, "bot_own_fast", "human")
        expect(hook.current.profileHiddenScope).toBeNull()
      } finally {
        hook.renderer.unmount()
      }
    },
  )

  it(
    "keeps non-owner hidden bots fail-closed on frame 0 in a server while /profile is pending",
    async () => {
      mocks.pathname = "/c/channels/s1/c1"
      mocks.friendsLoaded = true
      const peerBase = { name: "PeerBot", discriminator: "7777", avatar: "P", sub: "" }
      mocks.friendsList = [makeRosterEntry("bot_peer_hidden", { id: "rel_peer_bot", ...peerBase })]
      mocks.serverMembers = [makeRosterEntry("bot_peer_hidden", {
        id: "m_bot_peer_hidden", ...peerBase, statusEmoji: "🦥", statusText: "Chillin'",
      })]
      mocks.query.mockImplementation((path: string) =>
        path.includes("/bot_peer_hidden/profile") ? new Promise(() => {}) : {},
      )

      const hook = await renderController({ view: "server", activeServerId: "s1" })
      try {
        await act(async () => {
          writeCommunityProfilePatches([makeBotPatch("bot_peer_hidden", "PeerBot", "7777", {
            aboutMe: "SECRET PEER BIO",
            status: { statusEmoji: "⚡", statusText: "Working" },
            card: { mutualServers: 3, ownerHandle: "Alice#0001", ownedByViewer: false, botRuntime: "claude" },
          })], hook.registry)
        })

        await openProfileAt(hook, "PeerBot", { discriminator: "7777", userId: "bot_peer_hidden" })

        expect(hook.current.profile?.data).toMatchObject({
          userId: "bot_peer_hidden", scoped: true, mutual: 0, about: "",
          statusEmoji: "🦥", statusText: "Chillin'", identity: undefined,
        })
        expect(hook.current.profileHiddenScope).toBeNull()
        expect(hasQueryCall("/my-preferences")).toBe(false)
      } finally {
        hook.renderer.unmount()
      }
    },
  )

  it("starts page.open timer synchronously in openPage across page types without resetting an active matching timer", async () => {
    resetAnalyticsFoundationForTests()
    const hook = await renderController({ view: "server", activeServerId: "s1" })
    try {
      for (const [id, type] of [
        ["pg_doc", "docs"],
        ["pg_slides", "slides"],
        ["pg_dash", "dashboard"],
        ["pg_html", "page"],
      ] as const) {
        await act(async () => {
          hook.current.openPage({ kind: "alook_page", id, type, title: id })
        })
        const token = peekAnalyticsTimerToken("page.open", id)
        expect(token).toBeGreaterThan(0)
        await act(async () => {
          hook.current.openPage({ kind: "alook_page", id, type, title: id })
        })
        expect(peekAnalyticsTimerToken("page.open", id)).toBe(token)
      }
    } finally {
      hook.renderer.unmount()
      resetAnalyticsFoundationForTests()
    }
  })

  it("starts media_preview.open timers in previewImage and previewAttachment and preserves pointerdown handoff", async () => {
    await import("../media-overlays-lazy")
    const { startMediaPreviewOpen } = await import("@/lib/community/analytics/overlay-open-spans")
    resetAnalyticsFoundationForTests()
    const hook = await renderController({ view: "server", activeServerId: "s1" })
    try {
      const imgPtrToken = startMediaPreviewOpen("image_lightbox", "img_1", { pointerDown: true })
      expect(imgPtrToken).toBeGreaterThan(0)
      await act(async () => {
        hook.current.previewImage({ key: "img_1", originalUrl: "/img/1.png", name: "1.png" })
      })
      expect(peekAnalyticsTimerToken("media_preview.open", "img_1")).toBe(imgPtrToken)

      const attPtrToken = startMediaPreviewOpen("attachment_sheet", "att_1", { pointerDown: true })
      expect(attPtrToken).toBeGreaterThan(0)
      await act(async () => {
        hook.current.previewAttachment({
          id: "att_1",
          kind: "file",
          name: "doc.md",
          url: "/attachments/att_1",
          contentType: "text/markdown",
          sizeBytes: 10,
          size: "10 B",
        })
      })
      expect(peekAnalyticsTimerToken("media_preview.open", "att_1")).toBe(attPtrToken)
    } finally {
      hook.renderer.unmount()
      resetAnalyticsFoundationForTests()
    }
  })

  it("emits localized error toasts on addProfileFriend, acceptProfileFriend, and unknown profile lookup", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    const { FRIENDS_ERROR_MAP } = await import("@/lib/community/social/social-error-map")
    const hook = await renderController({ view: "server", activeServerId: "s1" })
    try {
      const boom = new Error("boom")
      mocks.query.mockRejectedValueOnce(boom)
      act(() => hook.current.addProfileFriend("u_remote"))
      await waitFor(() => {
        expect(mocks.toastApiError).toHaveBeenCalledWith(
          boom,
          m.community_shell_profile_friend_send_failed(),
          { map: FRIENDS_ERROR_MAP },
        )
      })

      mocks.query.mockRejectedValueOnce(boom)
      act(() => hook.current.acceptProfileFriend("fr_1"))
      await waitFor(() => {
        expect(mocks.toastApiError).toHaveBeenCalledWith(
          boom,
          m.community_shell_profile_accept_failed(),
          { map: FRIENDS_ERROR_MAP },
        )
      })

      await act(async () => {
        await hook.current.profileMessage("", "hi")
      })
      expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_profile_user_not_found())
    } finally {
      hook.renderer.unmount()
      setLocale("en", { reload: false })
    }
  })
})
