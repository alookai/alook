import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { ApplicationOwnerProvider, createApplicationOwner, type ApplicationOwner } from "@/lib/application-owner"
import { InviteAcceptClient } from "./invite-accept-client"

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
  update: vi.fn(),
  autojoin: false,
}))
let owner: ApplicationOwner
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }), useSearchParams: () => new URLSearchParams(mocks.autojoin ? "autojoin=1" : "") }))
vi.mock("sonner", () => ({ toast: Object.assign(mocks.toast, { error: mocks.toastError }) }))
vi.mock("@/lib/product-analytics", () => ({ captureProductAnalytics: vi.fn(async () => undefined) }))
vi.mock("@/lib/business-schema-lifecycle", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/business-schema-lifecycle")>()
  mocks.update.mockImplementation((expected = BUSINESS_SCHEMA_VERSION) => new actual.BusinessSchemaMismatch(expected))
  return { ...actual, requestBusinessSchemaUpdate: mocks.update }
})
vi.mock("@/lib/application-owner", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/application-owner")>(),
  PublicQueryProvider: ({ children }: { children: React.ReactNode }) => <ApplicationOwnerProvider owner={owner}><QueryClientProvider client={owner.queryClient}>{children}</QueryClientProvider></ApplicationOwnerProvider>,
}))

function current(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
}
function info() {
  return current({ serverId: "s1", serverName: "Example", serverIcon: null, serverDescription: "", memberCount: 0, memberPreview: [], inviter: null })
}
function error(message: string, status: number, domainCode?: string) {
  const code = status === 401 ? "unauthenticated" : status === 403 ? "not_allowed" : "invalid_input"
  return current(
    {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: { code, ...(domainCode ? { domainCode } : {}), message, retryable: false },
    },
    status,
  )
}
async function join() {
  fireEvent.click(await screen.findByRole("button", { name: "Join server" }))
}
beforeEach(() => {
  vi.clearAllMocks(); mocks.autojoin = false
  owner = createApplicationOwner("visitor", new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }))
})
afterEach(() => { owner.queryClient.clear(); vi.unstubAllGlobals() })

describe("actual public invite join caller", () => {
  it("sends the current contract, consumes the current navigation target and joins once", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(current({ serverId: "s1", member: { id: "current-operation-row" } }))
    vi.stubGlobal("fetch", fetchMock)
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/c/channels/s1"))
    expect(mocks.toast).toHaveBeenCalledWith("Joined server")
    const [path, options] = fetchMock.mock.calls[1]
    expect(path).toBe("/api/community/invites/invite/join")
    expect(options.method).toBe("POST")
    expect(new Headers(options.headers).get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it("keeps anonymous401 on the invite sign-in return path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(error("unauthorized", 401)))
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/sign-in?redirect=%2Fc%2Finvite%2Finvite%3Fautojoin%3D1"))
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled()
  })
  it("uses localized fallback for uncoded 4xx errors rather than leaking raw server prose", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(error("Already a member", 400)))
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't join this server right now. Try again."),
    )
    expect(mocks.push).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled()
  })
  it("maps domainCode server_banned on 403 to the localized banned message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn()
        .mockResolvedValueOnce(info())
        .mockResolvedValueOnce(error("You are banned from this server", 403, "server_banned")),
    )
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("You are banned from this server."),
    )
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it("autojoin performs only one current operation", async () => {
    mocks.autojoin = true
    const fetchMock = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(current({ serverId: "s1" }))
    vi.stubGlobal("fetch", fetchMock)
    const mounted = render(<InviteAcceptClient token="invite" />)
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/c/channels/s1"))
    mounted.rerender(<InviteAcceptClient token="invite" />)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(fetchMock.mock.calls.filter(([path]) => path.endsWith("/join"))).toHaveLength(1)
  })
  it.each(["bad-json", "bad-target", "same-version-header"])("keeps an active %s body as a local resource error and cancels its late successor", async kind => {
    const bad = () => kind === "bad-json" ? new Response("{", { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
      : kind === "same-version-header" ? Response.json({ serverId: "s1" }, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) + ".0" } })
      : current({ serverId: null })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(bad()))
    const mounted = render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't load this content. Try again."))
    expect(mocks.update).not.toHaveBeenCalled()
    mounted.unmount()
    mocks.update.mockClear()
    mocks.toast.mockClear()
    mocks.toastError.mockClear()
    let release!: (value: Response) => void
    const pending = new Promise<Response>(resolve => { release = resolve })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()).mockReturnValueOnce(pending))
    const next = render(<InviteAcceptClient token="invite" />)
    await join()
    next.rerender(<output>New screen</output>)
    await act(async () => { release(bad()); await pending })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })
  it("treats a lower confirmation as a retryable local error without triggering schema update or consuming its target", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json({ serverId: "old" }, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1) } })))
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't load this content. Try again."))
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })
  it("triggers schema update on a higher confirmation without consuming its target", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json({ serverId: "future" }, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION + 1) } })))
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(BUSINESS_SCHEMA_VERSION + 1))
    expect(mocks.toastError).toHaveBeenCalledWith("This page needs an update")
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("rejects non-invite /info JSON shapes safely and URL-encodes the token on requests", async () => {
    mocks.autojoin = true
    const fetchMock = vi.fn().mockResolvedValueOnce(current({ invites: [{ id: "inv-1" }] }))
    vi.stubGlobal("fetch", fetchMock)
    render(<InviteAcceptClient token="../servers/s1/invites#" />)
    await waitFor(() => expect(screen.getByText("This invite isn't working")).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/community/invites/..%2Fservers%2Fs1%2Finvites%23/info")
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("hides raw non-API errors behind plain invite load and join fallbacks", async () => {
    const { webSdk } = await import("@/lib/alook-sdk")
    const getInfoSpy = vi.spyOn(webSdk.invites, "getInfo").mockRejectedValueOnce(new Error("raw internal error"))
    const loadView = render(<InviteAcceptClient token="invite" />)
    await waitFor(() =>
      expect(
        screen.getByText("Couldn't load this invite right now. Check your connection and try again."),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByText(/raw internal error/i)).toBeNull()
    getInfoSpy.mockRestore()
    loadView.unmount()

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(info()))
    const joinSpy = vi.spyOn(webSdk.invites, "join").mockRejectedValueOnce(new Error("raw join failure"))
    render(<InviteAcceptClient token="invite" />)
    await join()
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't join this server right now. Try again."),
    )
    joinSpy.mockRestore()
  })

  it("shows Try again without Ref on retryable 503 invite load failure and hides it on 404 dead invites", async () => {
    let inviteCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/client-errors") return new Response(null, { status: 204 })
      inviteCalls += 1
      if (inviteCalls === 1) {
        return new Response("<html>503</html>", {
          status: 503,
          headers: {
            "Content-Type": "text/html",
            "X-Request-ID": "req-inv-503",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
        })
      }
      return info()
    })
    vi.stubGlobal("fetch", fetchMock)

    const view = render(<InviteAcceptClient token="invite" />)
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong."),
    )
    expect(screen.queryByText(/Ref:/)).toBeNull()
    const retryBtn = screen.getByRole("button", { name: "Try again" })
    expect(screen.getByRole("button", { name: "Back to Alook" })).toBeInTheDocument()

    fireEvent.click(retryBtn)
    await waitFor(() => expect(screen.getByRole("button", { name: "Join server" })).toBeInTheDocument())
    expect(inviteCalls).toBe(2)
    view.unmount()

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(error("Invite not found", 404)),
    )
    render(<InviteAcceptClient token="dead-invite" />)
    await waitFor(() => expect(screen.getByText("This invite has expired")).toBeInTheDocument())
    expect(screen.getByRole("alert")).toHaveTextContent("Ask the sender for a new link.")
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
    expect(screen.queryByText(/Ref:/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Back to Alook" }))
    expect(mocks.push).toHaveBeenCalledWith("/c/me")
  })
})
