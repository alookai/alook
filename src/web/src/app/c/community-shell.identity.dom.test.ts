import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import React from "react"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { dehydrate, QueryClient, useQueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { useCommunityWsStore } from "@/stores/community/ws"
import { clearAllPersistedCaches, createIdbPersister, PERSIST_BUSTER, readPersistedAccountIdentity } from "@/lib/query-persister"
import { communityKeys } from "@/lib/query-keys"

import { useCurrentUser } from "@/contexts/community/current-user"
import { CommunityLayoutClient } from "./community-layout-client"

const IDB_SAFE_FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const

const fixtures = vi.hoisted(() => ({
  user: { id: "user-a", name: "A", email: "a@example.test", avatar: "A" },
  pending: false, signedIn: true, sessionError: null as Error | null, refetch: vi.fn(async () => {}),
  fetch: vi.fn(), notifications: vi.fn(), ws: vi.fn(), attention: vi.fn(() => ({ isError: false, isSuccess: true, hasEmbeddedReadState: false })), projectionError: false,
  runtimeBootBlocking: false,
  useInternalBootState: false,
  setInternalBootBlocking: null as ((blocking: boolean) => void) | null,
  bootHostMounts: 0,
  bootHostUnmounts: 0,
  ownerDeviceAuthHostMounts: 0,
  lastInitialAuthEvent: null as unknown,
}))
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: fixtures.signedIn ? { user: fixtures.user } : null, isPending: fixtures.pending, error: fixtures.sessionError, refetch: fixtures.refetch }),
  currentSessionViewer: () => fixtures.sessionError && "status" in fixtures.sessionError && (fixtures.sessionError.status === 401 || fixtures.sessionError.status === 403) ? null : fixtures.pending || fixtures.sessionError ? undefined : fixtures.signedIn ? fixtures.user.id : null,
}))
vi.mock("@/lib/auth-session", () => ({
  useSession: () => ({ data: fixtures.signedIn ? { user: fixtures.user } : null, isPending: fixtures.pending, error: fixtures.sessionError, refetch: fixtures.refetch }),
  currentSessionViewer: () => fixtures.sessionError && "status" in fixtures.sessionError && (fixtures.sessionError.status === 401 || fixtures.sessionError.status === 403) ? null : fixtures.pending || fixtures.sessionError ? undefined : fixtures.signedIn ? fixtures.user.id : null,
  authClient: { signOut: vi.fn(async () => ({ error: null })) },
}))
vi.mock("@/components/runtime/authenticated-context-menu-boundary", () => ({ AuthenticatedContextMenuBoundary: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("@/components/runtime/authenticated-native-oauth-cleanup", () => ({ AuthenticatedNativeOauthCleanup: () => null }))
vi.mock("@/components/runtime/signup-tracker", () => ({ SignupTracker: () => null }))
vi.mock("@/components/community/shell/community-route-frame", () => ({ CommunityRouteFrame: () => React.createElement(EntryProbe) }))
vi.mock("next/navigation", () => ({ usePathname: () => "/c/me", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))
vi.mock("@tanstack/react-query-devtools", () => ({ ReactQueryDevtools: () => null }))
vi.mock("@/hooks/community/use-community-ws", () => ({ useCommunityWs: fixtures.ws }))
vi.mock("@/hooks/community/use-notification-settings", () => ({ useNotificationSettings: () => {
  fixtures.notifications()
  const registry = getCommunityDbRegistry(useQueryClient())!
  registries.set(registry.accountId!, registry)
} }))
vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/projections")>()
  return { ...actual, useCanonicalProfilesProjection: (...args: Parameters<typeof actual.useCanonicalProfilesProjection>) => {
    const result = actual.useCanonicalProfilesProjection(...args)
    return fixtures.projectionError ? { ...result, isReady: false, isError: true } : result
  } }
})
vi.mock("@/hooks/community/use-account-attention", () => ({ useAccountAttention: fixtures.attention }))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({ useNativeSystemNotifications: vi.fn() }))
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => fixtures.fetch(...args),
  registerCommunityReadDecoder: vi.fn(),
}))
vi.mock("@/components/perf/perf-trace-bootstrap", () => ({ PerfTraceBootstrap: () => null }))
vi.mock("@/components/community/shell/community-ws-reconnect-overlay", () => ({ CommunityWsReconnectBoundary: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("@/components/community/shell/community-restore-bootstrap", () => ({ CommunityRestoreBoundary: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("@/components/community/shell/owner-server-delete-route-guard", () => ({ OwnerServerDeleteRouteGuard: () => null }))
vi.mock("@/components/community/shell/owner-device-auth-host", () => ({
  OwnerDeviceAuthHost: ({ initialAuthEvent }: { initialAuthEvent?: unknown }) => {
    React.useEffect(() => {
      fixtures.ownerDeviceAuthHostMounts += 1
    }, [])
    fixtures.lastInitialAuthEvent = initialAuthEvent ?? null
    return null
  },
}))
vi.mock("@/hooks/community/use-desktop-local-daemon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-desktop-local-daemon")>()
  return {
    ...actual,
    useDesktopRuntimeBoot: (args: Parameters<typeof actual.useDesktopRuntimeBoot>[0]) => {
      const [internalBlocking, setInternalBlocking] = React.useState(true)
      React.useEffect(() => {
        if (!fixtures.useInternalBootState) return
        fixtures.bootHostMounts += 1
        fixtures.setInternalBootBlocking = setInternalBlocking
        return () => {
          fixtures.bootHostUnmounts += 1
        }
      }, [])
      const actualState = actual.useDesktopRuntimeBoot(args)
      const blocking = fixtures.useInternalBootState ? internalBlocking : fixtures.runtimeBootBlocking
      if (!blocking) return { ...actualState, blocking: false }
      return {
        ...actualState,
        blocking: true,
        phase: "downloading" as const,
        connectionOutcome: { kind: "pending" as const, step: "checking" as const },
        downloadedBytes: 1024,
        totalBytes: 4096,
        offline: false,
        errorMessage: null,
        checkingRevealed: true,
        startingStage: null,
        startingElapsedMs: 0,
      }
    },
  }
})
import { CommunityShell } from "./community-shell"

const registries = new Map<string, CommunityDbRegistry>()
const seen: Array<{ viewer: string | null; presence: string[] }> = []
const selfProfileCalls = () => fixtures.fetch.mock.calls.filter(([path]) => path === "/api/community/users/me/profile")
const self = (id: string) => ({ id, name: "Jane Roe", discriminator: "4242", aboutMe: "hello", bannerColor: null, avatar: "new-avatar", avatarVersion: 3, statusEmoji: null, statusText: "" })
function Probe() {
  const client = useQueryClient()
  const registry = getCommunityDbRegistry(client)!
  registries.set(registry.accountId!, registry)
  const viewer = useCommunityWsStore((state) => state.profileViewerId)
  const presence = useCommunityWsStore((state) => state.presenceByUserId)
  seen.push({ viewer, presence: [...presence.keys()] })
  return React.createElement("span", null, "content")
}
const ShellHost = CommunityShell as React.ComponentType<
  Omit<React.ComponentProps<typeof CommunityShell>, "children"> & { children?: React.ReactNode }
>
const tree = () =>
  React.createElement(ShellHost, { currentUser: fixtures.user }, React.createElement(Probe))
beforeEach(async () => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => true,
  }))
  await clearAllPersistedCaches()
  fixtures.user = { id: "user-a", name: "A", email: "a@example.test", avatar: "A" }
  fixtures.fetch.mockReset().mockImplementation((path: string) => {
    if (path === "/api/community/users/me/profile") return Promise.resolve(self(fixtures.user.id))
    if (path === "/api/community/users/me/read-state") return Promise.resolve({ revision: 0, readStates: [] })
    throw new Error(`Unexpected bootstrap endpoint: ${path}`)
  })
  fixtures.pending = false; fixtures.signedIn = true; fixtures.sessionError = null; fixtures.refetch.mockClear()
  fixtures.notifications.mockClear()
  fixtures.projectionError = false
  fixtures.runtimeBootBlocking = false
  fixtures.ownerDeviceAuthHostMounts = 0
  fixtures.lastInitialAuthEvent = null
  fixtures.ws.mockClear()
  fixtures.attention.mockClear()
  registries.clear(); seen.length = 0
})
afterEach(async () => { vi.useRealTimers(); await vi.dynamicImportSettled(); vi.unstubAllGlobals() })

describe("CommunityShell actual identity and bootstrap boundary", () => {
  it("remounts the native query boundary when the signed-in user changes", async () => {
    const view = render(tree())
    await waitFor(() => expect(registries.has("user-a")).toBe(true))
    const original = registries.get("user-a")!
    fixtures.user = { id: "user-b", name: "B", email: "b@example.test", avatar: "B" }
    view.rerender(tree())
    await waitFor(() => expect(registries.has("user-b")).toBe(true))
    expect(registries.get("user-b")!.queryClient).not.toBe(original.queryClient)
    await waitFor(() => expect(original.runtime.lifecycle.get().active).toBe(false))
  })

  it("never mounts B against A's profile presence", async () => {
    const view = render(tree())
    await waitFor(() => expect(registries.has("user-a")).toBe(true))
    act(() => registries.get("user-a")!.runtime.ws.actions.setPresence("user-a", "online"))
    seen.length = 0
    fixtures.user = { id: "user-b", name: "B", email: "b@example.test", avatar: "B" }
    view.rerender(tree())
    await waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect(seen.every((row) => row.viewer === "user-b" && row.presence.length === 0)).toBe(true)
  })

  it("deduplicates self-profile bootstrap under StrictMode without a render-phase update", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      render(React.createElement(React.StrictMode, null, tree()))
      await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
      await waitFor(() => expect(registries.get("user-a")!.collections.profiles.get("user-a")?.aboutMe).toBe("hello"))
      expect(report.mock.calls.flat().join("\n")).not.toMatch(/Cannot update a component|while rendering a different component/)
    } finally { report.mockRestore() }
  })

  it("loads self-profile fields into canonical DB while Query retains only the ID", async () => {
    render(tree())
    await waitFor(() => expect(registries.get("user-a")?.collections.profiles.get("user-a")?.avatarVersion).toBe(3))
    const registry = registries.get("user-a")!
    expect(registry.collections.profiles.get("user-a")).toMatchObject({ name: "Jane Roe", discriminator: "4242", aboutMe: "hello", avatar: "new-avatar", avatarVersion: 3, statusEmoji: null, statusText: "" })
    expect(registry.queryClient.getQueryData(communityKeys.selfProfile())).toEqual({ id: "user-a" })
    expect(fixtures.fetch).toHaveBeenCalledWith("/api/community/users/me/profile", expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "user-a" }))
  })

  it("seeds notificationPreferences cache when self-profile includes notifyBotMemoryUpdates", async () => {
    const normal = fixtures.fetch.getMockImplementation()!
    fixtures.fetch.mockImplementation((path: string, options: { authenticationAccount?: string }) =>
      path === "/api/community/users/me/profile"
        ? Promise.resolve({ ...self("user-a"), notifyBotMemoryUpdates: false })
        : normal(path, options),
    )
    render(tree())
    await waitFor(() =>
      expect(
        registries.get("user-a")?.queryClient.getQueryData(communityKeys.notificationPreferences()),
      ).toEqual({
        notifyBotMemoryUpdates: false,
      }),
    )
  })

  it("hydrates notification policy at the community root", async () => {
    render(tree())
    await waitFor(() => expect(fixtures.notifications).toHaveBeenCalled())
    expect(registries.get("user-a")).toBeDefined()
  })

  it("physically cancels A's held self-profile and rejects its late payload after B mounts", async () => {
    let finish!: (data: ReturnType<typeof self>) => void
    const normal = fixtures.fetch.getMockImplementation()!
    fixtures.fetch.mockImplementation((path: string, options: { authenticationAccount?: string }) => path === "/api/community/users/me/profile" && options.authenticationAccount === "user-a"
      ? new Promise((resolve) => { finish = resolve }) : normal(path, options))
    const view = render(tree())
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    const original = registries.get("user-a")!
    const signal = selfProfileCalls()[0][1].signal as AbortSignal
    fixtures.user = { id: "user-b", name: "B", email: "b@example.test", avatar: "B" }
    view.rerender(tree())
    await waitFor(() => expect(signal.aborted).toBe(true))
    await waitFor(() => expect(registries.get("user-b")?.collections.profiles.get("user-b")?.aboutMe).toBe("hello"))
    await act(async () => { finish({ ...self("user-a"), aboutMe: "stale A" }); await Promise.resolve() })
    const current = registries.get("user-b")!
    expect(current.collections.profiles.get("user-b")?.aboutMe).toBe("hello")
    expect(current.collections.profiles.get("user-a")).toBeUndefined()
    await waitFor(() => expect(original.queryClient.getQueryCache().getAll()).toHaveLength(0))
  })
})

it.each(["missing-core", "wrong-self"])("refuses a warm complete self %s before any canonical write", async defect => {
  const { communityRegistrySnapshot } = await import("@/test/community-registry-snapshot")
  render(tree())
  await waitFor(() => expect(registries.get("user-a")?.collections.profiles.get("user-a")?.avatarVersion).toBe(3))
  const registry = registries.get("user-a")!
  const before = communityRegistrySnapshot(registry)
  const malformed: Record<string, unknown> = { ...self("user-a"), name: "Must not publish" }
  if (defect === "missing-core") delete malformed.avatarVersion
  if (defect === "wrong-self") malformed.id = "foreign-self"
  const original = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile" ? Promise.resolve(malformed) : original(path, options))
  const query = registry.queryClient.getQueryCache().find({ queryKey: communityKeys.selfProfile(), exact: true })!
  await expect(registry.queryClient.query({ ...query.options, queryKey: communityKeys.selfProfile(), staleTime: 0 })).rejects.toThrow()
  expect(communityRegistrySnapshot(registry)).toEqual(before)
})


it("mounts the first full-user consumer only after native full self publication", async () => {
  const { useCurrentUser } = await import("@/contexts/community/current-user")
  let release!: (value: ReturnType<typeof self>) => void
  const held = new Promise<ReturnType<typeof self>>(resolve => { release = resolve })
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile" ? held : normal(path, options))
  const names: string[] = []
  function FullUserChild() {
    const user = useCurrentUser()
    names.push(user.name)
    return React.createElement("span", { "data-testid": "full-user-child" }, user.name)
  }
  const view = render(
    React.createElement(ShellHost, { currentUser: fixtures.user }, React.createElement(FullUserChild)),
  )
  await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
  expect(fixtures.notifications).toHaveBeenCalled()
  expect(fixtures.attention).toHaveBeenCalled()
  expect(fixtures.ws).toHaveBeenCalledWith({ viewerUserId: "user-a", deferInitialReadStateToAttention: true })
  await waitFor(() => expect(fixtures.fetch.mock.calls.some(([path]) => path === "/api/community/users/me/read-state")).toBe(true))
  expect(view.queryByTestId("full-user-child")).toBeNull()
  act(() => registries.get("user-a")!.runtime.ws.actions.setPresence("user-a", "online"))
  expect(view.queryByTestId("full-user-child")).toBeNull()
  await act(async () => { release(self(fixtures.user.id)) })
  await waitFor(() => expect(view.getByTestId("full-user-child").textContent).toBe("Jane Roe"))
  expect(names.length).toBeGreaterThan(0)
  expect(names.every(name => name === "Jane Roe")).toBe(true)
})

it("admits required legitimate null self fields without inventing identity values", async () => {
  const { useCurrentUser } = await import("@/contexts/community/current-user")
  const profile = { ...self("user-a"), avatar: null, bannerColor: null, statusEmoji: null, statusText: null }
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile" ? Promise.resolve(profile) : normal(path, options))
  function Name() { return React.createElement("span", null, useCurrentUser().name) }
  const view = render(
    React.createElement(ShellHost, { currentUser: fixtures.user }, React.createElement(Name)),
  )
  await waitFor(() => expect(view.getByText("Jane Roe")).toBeDefined())
  expect(registries.get("user-a")!.collections.profiles.get("user-a")).toMatchObject(profile)
})

it("keeps the full warm UI during held and failed background refresh", async () => {
  const view = render(tree())
  await waitFor(() => expect(view.getByText("content")).toBeDefined())
  const registry = registries.get("user-a")!
  await waitFor(() => expect(registry.queryClient.getQueryState(communityKeys.selfProfile())?.status).toBe("success"))
  let reject!: (error: Error) => void
  const held = new Promise((_, fail) => { reject = fail })
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile" ? held : normal(path, options))
  act(() => { void registry.queryClient.invalidateQueries({ queryKey: communityKeys.selfProfile() }) })
  await waitFor(() => expect(selfProfileCalls()).toHaveLength(2))
  expect(view.getByText("content")).toBeDefined()
  await act(async () => { reject(new Error("background unavailable")) })
  await waitFor(() => expect(registry.queryClient.getQueryState(communityKeys.selfProfile())?.status).toBe("error"), { timeout: 5_000 })
  expect(view.getByText("content")).toBeDefined()
  expect(view.queryByRole("alert")).toBeNull()
})

it("rereads a fresh cached ID if its full canonical self resource is absent", async () => {
  const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
  const view = render(tree())
  await waitFor(() => expect(view.getByText("content")).toBeDefined())
  const registry = registries.get("user-a")!
  let release!: (value: ReturnType<typeof self>) => void
  const held = new Promise<ReturnType<typeof self>>(resolve => { release = resolve })
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile" ? held : normal(path, options))
  await act(async () => { await writeCommunityCollectionRows(registry, "profiles", [], row => row.id) })
  expect(registry.queryClient.getQueryData(communityKeys.selfProfile())).toEqual({ id: "user-a" })
  await waitFor(() => expect(selfProfileCalls()).toHaveLength(2))
  expect(view.queryByText("content")).toBeNull()
  await act(async () => { release(self("user-a")) })
  await waitFor(() => expect(view.getByText("content")).toBeDefined())
  expect(selfProfileCalls()).toHaveLength(2)
})

it.each(["read-error", "malformed"])("offers retry without mounting missing-self UI on %s", async defect => {
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile"
    ? defect === "read-error" ? Promise.reject(new Error("self unavailable")) : Promise.resolve({ ...self("user-a"), avatarVersion: undefined })
    : normal(path, options))
  const view = render(tree())
  await waitFor(() => expect(selfProfileCalls()).toHaveLength(2), { timeout: 5_000 })
  const retry = await waitFor(() => view.getByRole("button", { name: "Try again" }), { timeout: 5_000 })
  expect(view.queryByText("content")).toBeNull()
  expect(view.getByRole("alert").textContent).toContain("Couldn't load your profile")
  expect(registries.get("user-a")!.collections.profiles.get("user-a")).toBeUndefined()
  fixtures.fetch.mockImplementation(normal)
  fireEvent.click(retry)
  await waitFor(() => expect(view.getByText("content")).toBeDefined())
  expect(selfProfileCalls()).toHaveLength(3)
})

it("offers a reload exit for a reported native self projection failure", async () => {
  fixtures.projectionError = true
  const view = render(tree())
  await waitFor(() => expect(registries.get("user-a")?.collections.profiles.get("user-a")?.avatarVersion).toBe(3))
  expect(view.queryByText("content")).toBeNull()
  const reload = vi.fn()
  const browserWindow = window
  vi.stubGlobal("window", new Proxy(browserWindow, { get: (target, key) => key === "location" ? { reload } : Reflect.get(target, key) }))
  fireEvent.click(view.getByRole("button", { name: "Reload" }))
  expect(reload).toHaveBeenCalledOnce()
  vi.stubGlobal("window", browserWindow)
  expect(view.getByRole("alert").textContent).toContain("Couldn't load your profile")
})


it.each([true, false])("uses restored full self immediately but waits for absent self fields (%s)", async complete => {
  const { useCurrentUser } = await import("@/contexts/community/current-user")
  const client = new QueryClient()
  const profile = self("user-a")
  client.setQueryData(communityKeys.communityDbCollection("user-a", "profiles"), complete ? [profile] : [{ id: profile.id, name: profile.name, discriminator: profile.discriminator, avatar: profile.avatar, avatarVersion: profile.avatarVersion }])
  const persister = createIdbPersister("user-a")
  await persister.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(client) })
  await waitFor(async () => expect((await persister.restoreClient())?.clientState.queries).toHaveLength(1))
  let release!: (value: ReturnType<typeof self>) => void
  const held = new Promise<ReturnType<typeof self>>(resolve => { release = resolve })
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile" ? held : normal(path, options))
  const names: string[] = []
  function Name() {
    const user = useCurrentUser()
    names.push(user.name)
    return React.createElement("span", { "data-testid": "restored-user" }, user.name)
  }
  const view = render(
    React.createElement(ShellHost, { currentUser: fixtures.user }, React.createElement(Name)),
  )
  await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
  if (complete) await waitFor(() => expect(view.getByTestId("restored-user").textContent).toBe("Jane Roe"))
  else expect(view.queryByTestId("restored-user")).toBeNull()
  await act(async () => { release(profile) })
  await waitFor(() => expect(view.getByTestId("restored-user").textContent).toBe("Jane Roe"))
  expect(names.every(name => name === "Jane Roe")).toBe(true)
  expect(selfProfileCalls()).toHaveLength(1)
  client.clear()
})


function EntryProbe() {
  const user = useCurrentUser()
  return React.createElement("output", { "data-testid": "entry-cached-name" }, user.name)
}

it("restores the real cold entry from online-populated IDB before session confirmation and retires it on rejection", async () => {
  const online = render(React.createElement(CommunityLayoutClient))
  await waitFor(() => expect(online.getByTestId("entry-cached-name")).toHaveTextContent("Jane Roe"))
  const original = registries.get("user-a")!
  const writer = createIdbPersister("user-a")
  await act(async () => {
    await writer.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(original.queryClient) })
  })
  await waitFor(async () => expect(await readPersistedAccountIdentity()).toEqual({ id: "user-a", email: "a@example.test" }))
  online.unmount()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  fixtures.signedIn = false; fixtures.pending = true
  fixtures.fetch.mockRejectedValue(new TypeError("offline"))
  const cold = render(React.createElement(CommunityLayoutClient))
  await waitFor(() => expect(cold.getByTestId("entry-cached-name")).toHaveTextContent("Jane Roe"))
  const restored = registries.get("user-a")!
  expect(restored).not.toBe(original)
  expect(restored.runtime.lifecycle.get().active).toBe(true)
  fixtures.pending = false; fixtures.sessionError = new TypeError("offline")
  cold.rerender(React.createElement(CommunityLayoutClient))
  expect(cold.getByTestId("entry-cached-name")).toHaveTextContent("Jane Roe")
  expect(registries.get("user-a")).toBe(restored)
  fixtures.sessionError = Object.assign(new Error("Session rejected"), { status: 401 })
  cold.rerender(React.createElement(CommunityLayoutClient))
  expect(cold.queryByTestId("entry-cached-name")).toBeNull()
  await waitFor(async () => expect(await writer.isCurrent()).toBe(false))
  expect(restored.runtime.lifecycle.get().active).toBe(false)
  expect(await readPersistedAccountIdentity()).toBeUndefined()
})

it("times out a stalled self-profile request and offers Try again recovery", async () => {
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: { signal?: AbortSignal }) => path === "/api/community/users/me/profile"
    ? new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
      })
    : normal(path, options))
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...IDB_SAFE_FAKE_TIMERS] })
  const view = render(tree())
  try {
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    const retry = await waitFor(() => view.getByRole("button", { name: "Try again" }))
    expect(view.getByRole("alert").textContent).toContain("Couldn't load your profile")
    expect(selfProfileCalls()).toHaveLength(1)
    fixtures.fetch.mockImplementation(normal)
    fireEvent.click(retry)
    await waitFor(() => expect(view.getByText("content")).toBeDefined())
  } finally {
    view.unmount()
  }
})

it("surfaces Try again and Reload when the self-profile boot gate stalls beyond 20s and emits profile_stall state without shifting fingerprint", async () => {
  const { computeClientErrorFingerprint, resetClientErrorTelemetryForTests } = await import("@alook/shared/client-errors")
  resetClientErrorTelemetryForTests()
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  const baseWindow = window
  vi.stubGlobal("window", new Proxy(baseWindow, {
    get(target, key) {
      if (key === "location") {
        return {
          href: "https://alook.ai/c/me",
          origin: "https://alook.ai",
          hostname: "alook.ai",
          pathname: "/c/me",
          search: "",
          hash: "",
          reload: vi.fn(),
        }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  }))
  vi.stubGlobal("navigator", {
    onLine: true,
    userAgent: "Mozilla/5.0",
    sendBeacon,
    serviceWorker: { controller: { state: "activated" } },
  })
  const normal = fixtures.fetch.getMockImplementation()!
  fixtures.fetch.mockImplementation((path: string, options: unknown) => path === "/api/community/users/me/profile"
    ? new Promise(() => {})
    : normal(path, options))
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...IDB_SAFE_FAKE_TIMERS] })
  const view = render(tree())
  try {
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    const alert = await waitFor(() => view.getByRole("alert"))
    expect(alert.textContent).toContain("Couldn't load your profile")
    const retryBtn = view.getByRole("button", { name: "Try again" })
    expect(retryBtn).toBeEnabled()
    expect(view.getByRole("button", { name: "Reload" })).toBeEnabled()
    fireEvent.click(retryBtn)

    const events: Array<Record<string, unknown>> = []
    for (const call of sendBeacon.mock.calls) {
      if (call[0] !== "/api/client-errors") continue
      const parsed = JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
      events.push(...parsed.events)
    }
    const stallEvent = events.find((e) => e.boundary === "community_shell_bootstrap" && e.code === "profile_stall")
    expect(stallEvent).toMatchObject({
      kind: "ui_load_failed",
      boundary: "community_shell_bootstrap",
      code: "profile_stall",
      fingerprint: computeClientErrorFingerprint({
        kind: "ui_load_failed",
        boundary: "community_shell_bootstrap",
        name: "Error",
        code: "profile_stall",
        surface: "/c/me",
        message: "community_shell_bootstrap profile_stall",
      }),
      state: expect.objectContaining({
        endpoint: "/api/community/users/me/profile",
        stallStage: "profile_bootstrap",
        recoveryAttempt: 0,
        elapsedMs: 20_000,
      }),
    })
    const retryEvent = events.find((e) => e.boundary === "community_shell_bootstrap" && e.kind === "ui_retry" && e.code === "try_again")
    expect(retryEvent).toMatchObject({
      state: expect.objectContaining({
        endpoint: "/api/community/users/me/profile",
        stallStage: "profile_bootstrap",
        recoveryAttempt: 0,
        elapsedMs: 20_000,
      }),
    })
  } finally {
    view.unmount()
    resetClientErrorTelemetryForTests()
  }
})

it("skips boot /me/read-state when /me/attention embeds readState and gates both while session is pending", async () => {
  fixtures.pending = true
  fixtures.attention.mockReturnValue({ isError: false, isSuccess: true, hasEmbeddedReadState: true })
  const view = render(tree())
  try {
    expect(fixtures.attention).toHaveBeenLastCalledWith({
      enabled: false,
      includeReadState: true,
      observeProjection: false,
    })
    expect(fixtures.fetch.mock.calls.filter(([path]) => path === "/api/community/users/me/read-state")).toHaveLength(0)

    fixtures.pending = false
    view.rerender(tree())
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    expect(fixtures.attention).toHaveBeenLastCalledWith({
      enabled: true,
      includeReadState: true,
      observeProjection: false,
    })
    expect(fixtures.fetch.mock.calls.filter(([path]) => path === "/api/community/users/me/read-state")).toHaveLength(0)
  } finally {
    view.unmount()
  }
})

it("hydrates cross-device first_human_message activation from /me/profile on fresh localStorage without re-arming legacy/activated users", async () => {
  localStorage.clear()
  const nativeFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
  vi.stubGlobal("fetch", nativeFetch)
  const { captureFirstHumanMessage } = await import("@/lib/product-analytics")

  // 1. Fresh device for unactivated user receives pendingFirstHumanMessage from /me/profile
  fixtures.fetch.mockImplementation((path: string) => {
    if (path === "/api/community/users/me/profile") return Promise.resolve({ ...self(fixtures.user.id), pendingFirstHumanMessage: "web_landing" })
    if (path === "/api/community/users/me/read-state") return Promise.resolve({ revision: 0, readStates: [] })
    throw new Error(`Unexpected bootstrap endpoint: ${path}`)
  })
  const view = render(tree())
  try {
    await waitFor(() => expect(localStorage.getItem("alook:first-human-message-pending")).not.toBeNull())
    expect(JSON.parse(localStorage.getItem("alook:first-human-message-pending")!)).toMatchObject({
      accountId: "user-a",
      entrySource: "web_landing",
    })

    // First real message on this new device stamps /first-human-message strictly once
    captureFirstHumanMessage("user-a", "dm")
    captureFirstHumanMessage("user-a", "dm")
    expect(nativeFetch).toHaveBeenCalledExactlyOnceWith(
      "/api/community/analytics/first-human-message",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ conversationType: "dm" }) }),
    )
    expect(localStorage.getItem("alook:first-human-message-pending")).toBeNull()
  } finally {
    view.unmount()
  }

  // 2. Activated or legacy user (field omitted) never arms localStorage
  fixtures.user = { id: "user-b", name: "B", email: "b@example.test", avatar: "B" }
  fixtures.fetch.mockImplementation((path: string) => {
    if (path === "/api/community/users/me/profile") return Promise.resolve(self("user-b"))
    if (path === "/api/community/users/me/read-state") return Promise.resolve({ revision: 0, readStates: [] })
    throw new Error(`Unexpected bootstrap endpoint: ${path}`)
  })
  const view2 = render(tree())
  try {
    await waitFor(() => expect(view2.getByText("content")).toBeDefined())
    expect(localStorage.getItem("alook:first-human-message-pending")).toBeNull()
  } finally {
    view2.unmount()
    localStorage.clear()
  }
})

it("gates /me/profile on onlineAccount so pending boot emits zero app.boot aborts and never retries AbortError", async () => {
  const { flushAnalyticsEvents, resetAnalyticsFoundationForTests } = await import("@/lib/analytics-foundation")
  resetAnalyticsFoundationForTests()
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

  fixtures.pending = true
  const view = render(tree())
  try {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)) })
    flushAnalyticsEvents()
    expect(selfProfileCalls()).toHaveLength(0)
    expect(sendBeacon).not.toHaveBeenCalled()

    fixtures.pending = false
    view.rerender(tree())
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    await waitFor(() => expect(view.getByText("content")).toBeDefined())
    // app.boot now measures real first-paint E2E via double-rAF + breakdown spans.
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })
    })
    flushAnalyticsEvents()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
    expect(payload.events).toContainEqual(expect.objectContaining({
      kind: "operation",
      name: "app.boot",
      surface: "community",
      target: "cold",
      outcome: "ok",
    }))
    expect(payload.events).toContainEqual(expect.objectContaining({
      kind: "operation",
      name: "ui.span.fetch",
      surface: "app.boot",
      target: "fetch",
    }))
    expect(payload.events).toContainEqual(expect.objectContaining({
      kind: "operation",
      name: "ui.span.render",
      surface: "app.boot",
      target: "render",
    }))
    expect(payload.events).toContainEqual(expect.objectContaining({
      kind: "operation",
      name: "ui.span.paint_gpu",
      surface: "app.boot",
      target: "paint_gpu",
    }))
  } finally {
    view.unmount()
    resetAnalyticsFoundationForTests()
  }

  fixtures.pending = false
  fixtures.fetch.mockReset().mockImplementation((path: string) => {
    if (path === "/api/community/users/me/profile") return Promise.reject(new DOMException("Cancelled", "AbortError"))
    if (path === "/api/community/users/me/read-state") return Promise.resolve({ revision: 0, readStates: [] })
    throw new Error(`Unexpected bootstrap endpoint: ${path}`)
  })
  const abortedView = render(tree())
  try {
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
    expect(selfProfileCalls()).toHaveLength(1)
  } finally {
    abortedView.unmount()
    resetAnalyticsFoundationForTests()
  }
})

it("P2-3: pauses the 20s profile stall timeout while Desktop runtime boot screen is blocking and refetches after a 15s TimeoutError once unblocked", async () => {
  await import("@/components/community/shell/desktop-runtime-boot-host")
  ;(window as unknown as Record<string, unknown>).__TAURI__ = {}
  vi.useFakeTimers({ toFake: [...IDB_SAFE_FAKE_TIMERS] })
  fixtures.runtimeBootBlocking = true
  let attempt = 0
  fixtures.fetch.mockReset().mockImplementation((path: string) => {
    if (path === "/api/community/users/me/profile") {
      attempt += 1
      if (attempt === 1) return Promise.reject(new DOMException("Timed out loading your profile", "TimeoutError"))
      return Promise.resolve(self(fixtures.user.id))
    }
    if (path === "/api/community/users/me/read-state") return Promise.resolve({ revision: 0, readStates: [] })
    throw new Error(`Unexpected bootstrap endpoint: ${path}`)
  })

  const view = render(tree())
  try {
    await act(async () => {
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(25_000)
    })
    // Still showing Desktop boot screen — never renders profile error alert while runtimeBoot.blocking is true.
    expect(view.queryByText("Couldn't load your profile.")).toBeNull()
    expect(selfProfileCalls()).toHaveLength(1)

    // Unblock Desktop runtime boot -> triggers 1-shot refetch after TimeoutError and recovers smoothly to content.
    fixtures.runtimeBootBlocking = false
    view.rerender(tree())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(selfProfileCalls()).toHaveLength(2)
    expect(view.getByText("content")).toBeDefined()
  } finally {
    delete (window as unknown as Record<string, unknown>).__TAURI__
    view.unmount()
  }
})

it("keeps DesktopRuntimeBootHost mounted without remount loop across internal useState blocking true -> false", async () => {
  await import("@/components/community/shell/desktop-runtime-boot-host")
  ;(window as unknown as Record<string, unknown>).__TAURI__ = {}
  fixtures.useInternalBootState = true
  fixtures.setInternalBootBlocking = null
  fixtures.bootHostMounts = 0
  fixtures.bootHostUnmounts = 0
  fixtures.fetch.mockReset().mockImplementation((path: string) => {
    if (path === "/api/community/users/me/profile") return Promise.resolve(self(fixtures.user.id))
    if (path === "/api/community/users/me/read-state") return Promise.resolve({ revision: 0, readStates: [] })
    throw new Error(`Unexpected bootstrap endpoint: ${path}`)
  })

  const view = render(tree())
  try {
    await waitFor(() => expect(fixtures.setInternalBootBlocking).toBeTypeOf("function"))
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    // Fail-closed initial state: shell content never flashes while Desktop boot is blocking.
    expect(view.queryByText("content")).toBeNull()
    expect(fixtures.bootHostMounts).toBe(1)
    expect(fixtures.bootHostUnmounts).toBe(0)

    act(() => {
      fixtures.setInternalBootBlocking?.(false)
    })

    await waitFor(() => expect(view.getByText("content")).toBeDefined())
    // Stable root Fragment shape keeps DesktopRuntimeBootHost mounted (0 unmounts, no loop back to true).
    expect(fixtures.bootHostMounts).toBe(1)
    expect(fixtures.bootHostUnmounts).toBe(0)
  } finally {
    fixtures.useInternalBootState = false
    fixtures.setInternalBootBlocking = null
    delete (window as unknown as Record<string, unknown>).__TAURI__
    view.unmount()
  }
})

it("exempts BusinessSchemaMismatch from bootstrapFailed error screen and retries", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...IDB_SAFE_FAKE_TIMERS] })
  const { BusinessSchemaMismatch } = await import("@/lib/business-schema-lifecycle")
  fixtures.fetch.mockReset().mockImplementation((path: string) =>
    path === "/api/community/users/me/profile"
      ? Promise.reject(new BusinessSchemaMismatch(27, "upgrade"))
      : Promise.resolve({ revision: 0, readStates: [] }))
  const view = render(tree())
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000) })
    expect(registries.get("user-a")!.queryClient.getQueryState(communityKeys.selfProfile())?.status).toBe("error")
    expect(selfProfileCalls()).toHaveLength(1)
    expect(view.queryByText("Couldn't load your profile.")).toBeNull()
    expect(view.queryByRole("button", { name: "Try again" })).toBeNull()
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it("gates app.boot per viewerId across warm/cold boot, post-boot refetch error, and account switch", async () => {
  const {
    flushAnalyticsEvents,
    peekAnalyticsTimerToken,
    resetAnalyticsFoundationForTests,
  } = await import("@/lib/analytics-foundation")
  resetAnalyticsFoundationForTests()
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

  const readAllEvents = async () => {
    flushAnalyticsEvents()
    const batches = await Promise.all(
      sendBeacon.mock.calls.map(async ([, body]) =>
        JSON.parse(typeof body === "string" ? body : await (body as Blob).text()) as {
          events: Array<Record<string, unknown>>
        },
      ),
    )
    sendBeacon.mockClear()
    return batches.flatMap((b) => b.events)
  }
  const readBootEvents = async () => (await readAllEvents()).filter((e) => e.name === "app.boot")

  const flushDoubleRaf = () => act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
  })

  const view = render(tree())
  try {
    await waitFor(() => expect(view.getByText("content")).toBeDefined())
    await flushDoubleRaf()
    const webColdEvents = await readAllEvents()
    expect(webColdEvents.filter((e) => e.name === "app.boot")).toEqual([
      expect.objectContaining({ name: "app.boot", surface: "community", target: "cold", outcome: "ok" }),
    ])
    expect(webColdEvents.some((e) => e.name === "ui.span.runtime_boot")).toBe(false)
    expect(peekAnalyticsTimerToken("app.boot", "user-a")).toBe(0)

    // Post-boot /me/profile refetch error MUST NOT start an orphan app.boot timer or emit a bogus app.boot error.
    const registryA = registries.get("user-a")!
    const normal = fixtures.fetch.getMockImplementation()!
    fixtures.fetch.mockImplementation((path: string, opts: unknown) =>
      path === "/api/community/users/me/profile"
        ? Promise.reject(Object.assign(new Error("boom"), { status: 503 }))
        : normal(path, opts),
    )
    await act(async () => {
      await registryA.queryClient.invalidateQueries({ queryKey: communityKeys.selfProfile() })
    })
    await waitFor(() => expect(selfProfileCalls().length).toBeGreaterThanOrEqual(2))
    await flushDoubleRaf()
    expect(peekAnalyticsTimerToken("app.boot", "user-a")).toBe(0)
    expect(await readBootEvents()).toEqual([])

    // Switching viewerId resets bootMeasuredViewerRef and measures user-b boot once cleanly.
    fixtures.fetch.mockImplementation(normal)
    fixtures.user = { id: "user-b", name: "B", email: "b@example.test", avatar: "B" }
    view.rerender(tree())
    await waitFor(() => expect(registries.get("user-b")?.collections.profiles.get("user-b")?.id).toBe("user-b"))
    await flushDoubleRaf()
    expect(await readBootEvents()).toEqual([
      expect.objectContaining({ name: "app.boot", surface: "community", outcome: "ok" }),
    ])
    expect(peekAnalyticsTimerToken("app.boot", "user-b")).toBe(0)

    // Warm boot from persisted IDB finishes while /me/profile is held; held fetch failure emits 0 app.boot errors.
    const seedClient = new QueryClient()
    seedClient.setQueryData(
      communityKeys.communityDbCollection("user-b", "profiles"),
      [self("user-b")],
    )
    const persister = createIdbPersister("user-b")
    await persister.persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: dehydrate(seedClient),
    })
    let rejectWarmFetch!: (error: Error) => void
    const heldWarmFetch = new Promise<never>((_resolve, reject) => { rejectWarmFetch = reject })
    fixtures.fetch.mockImplementation((path: string, opts: unknown) =>
      path === "/api/community/users/me/profile" ? heldWarmFetch : normal(path, opts),
    )
    view.unmount()
    const warmView = render(tree())
    try {
      await waitFor(() => expect(warmView.getByText("content")).toBeDefined())
      await flushDoubleRaf()
      expect(await readBootEvents()).toEqual([
        expect.objectContaining({ name: "app.boot", surface: "community", target: "warm", outcome: "ok" }),
      ])
      expect(peekAnalyticsTimerToken("app.boot", "user-b")).toBe(0)

      await act(async () => { rejectWarmFetch(Object.assign(new Error("warm refresh failed"), { status: 503 })) })
      await flushDoubleRaf()
      expect(await readBootEvents()).toEqual([])
      expect(peekAnalyticsTimerToken("app.boot", "user-b")).toBe(0)
    } finally {
      warmView.unmount()
    }
  } finally {
    view.unmount()
    resetAnalyticsFoundationForTests()
  }
})

it("does not mount OwnerDeviceAuthHost on unprotected Web/Mobile /c boot until onOwnerAuthRequired fires", async () => {
  const { emitOwnerAuthRequired, resetOwnerStubForTest } = await import("@/lib/owner-auth/egress-stub")
  resetOwnerStubForTest()
  const view = render(tree())
  try {
    await waitFor(() => expect(view.getByText("content")).toBeDefined())
    await vi.dynamicImportSettled()
    expect(fixtures.ownerDeviceAuthHostMounts).toBe(0)

    const event = { kind: "control" as const, scope: "bot:create", pathname: "/api/community/bots" }
    act(() => { emitOwnerAuthRequired(event) })
    await waitFor(() => expect(fixtures.ownerDeviceAuthHostMounts).toBe(1))
    expect(fixtures.lastInitialAuthEvent).toEqual(event)
  } finally {
    resetOwnerStubForTest()
    view.unmount()
  }
})

it("isolates Desktop runtimeBootBlocking wait into ui.span.runtime_boot without inflating ui.span.render or altering total app.boot", async () => {
  await import("@/components/community/shell/desktop-runtime-boot-host")
  const { flushAnalyticsEvents, resetAnalyticsFoundationForTests } = await import("@/lib/analytics-foundation")
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

  let nowMs = 1_000
  const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs)
  ;(window as unknown as Record<string, unknown>).__TAURI__ = {}
  fixtures.useInternalBootState = true
  resetAnalyticsFoundationForTests()

  const view = render(tree())
  try {
    await waitFor(() => expect(selfProfileCalls()).toHaveLength(1))
    await waitFor(() => expect(fixtures.setInternalBootBlocking).not.toBeNull())

    // Simulate 4,000 ms of native Desktop daemon provisioning / first-pair wait after profile fetch finished.
    nowMs += 4_000
    act(() => { fixtures.setInternalBootBlocking?.(false) })
    // Simulate 35 ms of post-unblock React render before paint.
    nowMs += 35
    await waitFor(() => expect(view.getByText("content")).toBeDefined())
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          nowMs += 16
          requestAnimationFrame(() => {
            nowMs += 18
            resolve()
          })
        })
      })
    })
    flushAnalyticsEvents()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as {
      events: Array<{ name: string; surface?: string; target?: string; durationMs?: number; outcome?: string }>
    }
    const appBoot = payload.events.find((e) => e.name === "app.boot")
    const runtimeBootSpan = payload.events.find((e) => e.name === "ui.span.runtime_boot")
    const renderSpan = payload.events.find((e) => e.name === "ui.span.render")
    expect(appBoot).toMatchObject({ name: "app.boot", surface: "community", outcome: "ok" })
    expect(Number(appBoot?.durationMs)).toBeGreaterThanOrEqual(4_000)
    expect(runtimeBootSpan).toMatchObject({
      name: "ui.span.runtime_boot",
      surface: "app.boot",
      target: "runtime_boot",
      outcome: "ok",
    })
    expect(Number(runtimeBootSpan?.durationMs)).toBeGreaterThanOrEqual(4_000)
    expect(renderSpan).toMatchObject({ name: "ui.span.render", surface: "app.boot", target: "render" })
    expect(Number(renderSpan?.durationMs)).toBeLessThan(1_000)
  } finally {
    fixtures.useInternalBootState = false
    fixtures.setInternalBootBlocking = null
    delete (window as unknown as Record<string, unknown>).__TAURI__
    perfNowSpy.mockRestore()
    view.unmount()
    resetAnalyticsFoundationForTests()
  }
})
