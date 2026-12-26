import "fake-indexeddb/auto"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { clearAllPersistedCaches } from "@/lib/query-persister"
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors"
import { resetCommunityBootStallForTests } from "@/hooks/use-community-boot-stall"

const fixtures = vi.hoisted(() => ({
  user: { id: "user-a", name: "A", email: "a@example.test", avatar: "A" },
  signedIn: false,
  sessionError: null as Error | null,
  refetch: vi.fn(async () => {}),
  apiFetch: vi.fn((..._args: unknown[]) => new Promise(() => {})),
}))

vi.mock("@/lib/auth-client", () => ({
  signOut: vi.fn(async () => ({ error: null })),
  useSession: () => ({
    data: fixtures.signedIn ? { user: fixtures.user } : null,
    isPending: false,
    error: fixtures.sessionError,
    refetch: fixtures.refetch,
  }),
  currentSessionViewer: () => (fixtures.signedIn ? fixtures.user.id : undefined),
}))
vi.mock("@/lib/auth-session", () => ({
  useSession: () => ({
    data: fixtures.signedIn ? { user: fixtures.user } : null,
    isPending: false,
    error: fixtures.sessionError,
    refetch: fixtures.refetch,
  }),
  currentSessionViewer: () => (fixtures.signedIn ? fixtures.user.id : undefined),
}))
vi.mock("next/navigation", () => ({
  usePathname: () => "/c/me",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
}))
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => fixtures.apiFetch(...args),
  registerCommunityReadDecoder: vi.fn(),
}))
vi.mock("@/hooks/community/use-community-ws", () => ({ useCommunityWs: vi.fn() }))
vi.mock("@/hooks/community/use-notification-settings", () => ({ useNotificationSettings: vi.fn() }))
vi.mock("@/hooks/community/use-account-attention", () => ({
  useAccountAttention: () => ({ isError: false, isSuccess: true, hasEmbeddedReadState: true }),
}))
vi.mock("@/lib/community/ws/read-state-reconciliation", () => ({ useAccountReadState: vi.fn() }))
vi.mock("@/components/perf/perf-trace-bootstrap", () => ({ PerfTraceBootstrap: () => null }))
vi.mock("@/components/community/shell/community-ws-reconnect-overlay", () => ({
  CommunityWsReconnectBoundary: ({ children }: { children: ReactNode }) => children,
}))
vi.mock("@/components/community/shell/community-restore-bootstrap", () => ({
  CommunityRestoreBoundary: ({ children }: { children: ReactNode }) => children,
}))
vi.mock("@/components/community/shell/owner-server-delete-route-guard", () => ({
  OwnerServerDeleteRouteGuard: () => null,
}))
vi.mock("@/components/community/shell/community-account-pending-frame", () => ({
  CommunityAccountPendingFrame: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/community/shell/community-session-pending-frame", () => ({
  CommunitySessionPendingFrame: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}))

import { CommunityLayoutClient } from "./community-layout-client"
import { CommunityShell } from "./community-shell"

const ORIG_WINDOW = window

function stubHost(href = "https://alook.ai/c/me") {
  const url = new URL(href)
  vi.stubGlobal("window", new Proxy(ORIG_WINDOW, {
    get(target, key) {
      if (key === "location") return url
      return Reflect.get(target, key, target)
    },
  }))
}

async function decodeBeacons(sendBeacon: ReturnType<typeof vi.fn>) {
  const out: Array<Record<string, unknown>> = []
  for (const call of sendBeacon.mock.calls) {
    const blob = call[1] as Blob
    const parsed = JSON.parse(await blob.text()) as { events: Array<Record<string, unknown>> }
    out.push(...parsed.events)
  }
  return out
}

describe("CommunityLayoutClient & CommunityShell real Retry telemetry", () => {
  let sendBeaconMock: ReturnType<typeof vi.fn>
  let online: boolean

  beforeEach(async () => {
    resetClientErrorTelemetryForTests()
    resetCommunityBootStallForTests()
    await clearAllPersistedCaches()
    sendBeaconMock = vi.fn(() => true)
    online = true
    fixtures.signedIn = false
    fixtures.sessionError = null
    fixtures.refetch.mockClear()
    fixtures.apiFetch.mockReset().mockImplementation(() => new Promise(() => {}))
    stubHost("https://alook.ai/c/me")
    vi.stubGlobal("navigator", {
      get onLine() { return online },
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: { controller: { state: "activated" } },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetClientErrorTelemetryForTests()
    resetCommunityBootStallForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("reports online session failure and Retry click in real CommunityLayoutClient, and suppresses when offline", async () => {
    fixtures.sessionError = new Error("session unavailable")
    const view = render(<CommunityLayoutClient />)
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check your account.")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(fixtures.refetch).toHaveBeenCalledOnce()
    view.unmount()

    const events = await decodeBeacons(sendBeaconMock)
    expect(events.some((e) =>
      e.kind === "ui_load_failed"
      && e.boundary === "community_session_entry"
      && e.code === "session_check_failed"
      && e.message === "session unavailable"
      && (e.state as { endpoint?: string })?.endpoint === "/api/auth/get-session",
    )).toBe(true)
    expect(events.some((e) =>
      e.kind === "ui_retry"
      && e.boundary === "community_session_entry"
      && e.code === "retry",
    )).toBe(true)

    // Offline suppresses both show and Retry click
    sendBeaconMock.mockClear()
    resetClientErrorTelemetryForTests()
    online = false
    const offlineView = render(<CommunityLayoutClient />)
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(sendBeaconMock).not.toHaveBeenCalled()
    offlineView.unmount()
  })

  it("reports online shell stall Try again in real CommunityShell", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    fixtures.signedIn = true
    const view = render(
      <CommunityShell currentUser={{ id: fixtures.user.id, email: fixtures.user.email }}>
        <div>Ready</div>
      </CommunityShell>,
    )
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(screen.getByRole("alert")).toHaveTextContent("Could not load your profile.")
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    } finally {
      view.unmount()
    }

    const events = await decodeBeacons(sendBeaconMock)
    expect(events.some((e) =>
      e.kind === "ui_load_failed"
      && e.boundary === "community_shell_bootstrap"
      && e.code === "profile_stall"
      && Array.isArray(e.stack) && e.stack.length === 0
      && (e.state as { endpoint?: string })?.endpoint === "/api/community/users/me/profile",
    )).toBe(true)
    expect(events.some((e) =>
      e.kind === "ui_retry"
      && e.boundary === "community_shell_bootstrap"
      && e.code === "try_again"
      && Array.isArray(e.stack) && e.stack.length === 0,
    )).toBe(true)
  })
})
