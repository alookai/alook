import rawContractInput0 from "../app/c/layout.tsx?raw"
import rawContractInput1 from "../app/c/community-layout-client.tsx?raw"
import authenticatedEntry from "../app/c/community-authenticated-entry.tsx?raw"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cleanupAuthenticatedNativeOauthResidue } from "./native-oauth-authenticated-cleanup"

const sharedMocks = vi.hoisted(() => ({
  isDesktop: vi.fn(),
  isTauri: vi.fn(),
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return { ...actual, ...sharedMocks }
})
vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return { ...actual, ...sharedMocks }
})

const snapshot = {
  attemptId: "a".repeat(43),
  provider: "google",
  redirectPath: "/c/me/machines",
  expiresAt: Date.now() + 60_000,
  waiting: true,
} as const

const proof = {
  attemptId: snapshot.attemptId,
  state: "s".repeat(43),
  verifier: "v".repeat(43),
}

function makeDeps() {
  const invoke = vi.fn(
    async (command: string, _args?: Record<string, unknown>): Promise<unknown> => {
      if (command === "native_oauth_snapshot") return snapshot
      if (command === "native_oauth_cancel") return proof
      throw new Error(`unexpected command: ${command}`)
    },
  )
  return {
    isNativeTauri: vi.fn(() => true),
    invoke: invoke as typeof invoke &
      (<T>(command: string, args?: Record<string, unknown>) => Promise<T>),
    postCancel: vi.fn(async () => new Response(null, { status: 204 })),
  }
}

describe("cleanupAuthenticatedNativeOauthResidue", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    sharedMocks.isDesktop.mockReturnValue(false)
    sharedMocks.isTauri.mockReturnValue(false)
    sharedMocks.tauriInvoke.mockReset()
  })

  it.each([
    ["desktop", true],
    ["mobile", false],
  ] as const)("uses the browser adapter for %s Tauri cleanup", async (_platform, desktop) => {
    sharedMocks.isDesktop.mockReturnValue(desktop)
    sharedMocks.isTauri.mockReturnValue(true)
    sharedMocks.tauriInvoke.mockImplementation(async (command: string) => {
      if (command === "native_oauth_snapshot") return snapshot
      if (command === "native_oauth_cancel") return proof
      throw new Error(`unexpected command: ${command}`)
    })
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 204 }),
    )

    await cleanupAuthenticatedNativeOauthResidue()

    expect(sharedMocks.tauriInvoke.mock.calls).toEqual([
      ["native_oauth_snapshot"],
      ["native_oauth_cancel", { attemptId: snapshot.attemptId }],
    ])
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/api/auth/native/cancel",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(proof),
        signal: expect.any(AbortSignal),
      }),
    )
  })

  it("is a no-op outside native Tauri", async () => {
    const deps = makeDeps()
    deps.isNativeTauri.mockReturnValue(false)

    await cleanupAuthenticatedNativeOauthResidue(deps)

    expect(deps.invoke).not.toHaveBeenCalled()
    expect(deps.postCancel).not.toHaveBeenCalled()
  })

  it("only reads the snapshot when no attempt exists", async () => {
    const deps = makeDeps()
    deps.invoke.mockResolvedValue(null)

    await cleanupAuthenticatedNativeOauthResidue(deps)

    expect(deps.invoke).toHaveBeenCalledExactlyOnceWith("native_oauth_snapshot")
    expect(deps.postCancel).not.toHaveBeenCalled()
  })

  it("does not contact the server when native cancel finds no current attempt", async () => {
    const deps = makeDeps()
    deps.invoke
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(null)

    await cleanupAuthenticatedNativeOauthResidue(deps)

    expect(deps.invoke.mock.calls).toEqual([
      ["native_oauth_snapshot"],
      ["native_oauth_cancel", { attemptId: snapshot.attemptId }],
    ])
    expect(deps.postCancel).not.toHaveBeenCalled()
  })

  it("cancels the exact residue locally before posting the proof", async () => {
    const deps = makeDeps()

    await cleanupAuthenticatedNativeOauthResidue(deps)

    expect(deps.invoke.mock.calls).toEqual([
      ["native_oauth_snapshot"],
      ["native_oauth_cancel", { attemptId: snapshot.attemptId }],
    ])
    expect(deps.postCancel).toHaveBeenCalledExactlyOnceWith(proof)
  })

  it.each(["snapshot", "cancel"])(
    "does not contact the server when native %s fails",
    async (failure) => {
      const deps = makeDeps()
      deps.invoke.mockImplementation(async (command: string) => {
        if (command === "native_oauth_snapshot") {
          if (failure === "snapshot") throw new Error("store unavailable")
          return snapshot
        }
        if (command === "native_oauth_cancel") throw new Error("store unavailable")
        throw new Error(`unexpected command: ${command}`)
      })

      await expect(cleanupAuthenticatedNativeOauthResidue(deps)).rejects.toThrow(
        "store unavailable",
      )
      expect(deps.postCancel).not.toHaveBeenCalled()
    },
  )

  it("retries native cleanup on a later authenticated mount", async () => {
    const deps = makeDeps()
    deps.invoke.mockRejectedValueOnce(new Error("store unavailable"))

    await expect(cleanupAuthenticatedNativeOauthResidue(deps)).rejects.toThrow(
      "store unavailable",
    )
    expect(deps.postCancel).not.toHaveBeenCalled()

    await cleanupAuthenticatedNativeOauthResidue(deps)

    expect(deps.invoke.mock.calls.slice(-2)).toEqual([
      ["native_oauth_snapshot"],
      ["native_oauth_cancel", { attemptId: snapshot.attemptId }],
    ])
    expect(deps.postCancel).toHaveBeenCalledExactlyOnceWith(proof)
  })

  it("keeps completed local cleanup final when server cancellation returns 503", async () => {
    const deps = makeDeps()
    deps.postCancel.mockResolvedValue(new Response(null, { status: 503 }))

    await expect(cleanupAuthenticatedNativeOauthResidue(deps)).resolves.toBeUndefined()
    expect(deps.invoke.mock.calls).toEqual([
      ["native_oauth_snapshot"],
      ["native_oauth_cancel", { attemptId: snapshot.attemptId }],
    ])
  })

  it("keeps completed local cleanup final when server cancellation rejects", async () => {
    const deps = makeDeps()
    deps.postCancel.mockRejectedValue(new Error("server unavailable"))

    await expect(cleanupAuthenticatedNativeOauthResidue(deps)).resolves.toBeUndefined()
    expect(deps.invoke.mock.calls).toEqual([
      ["native_oauth_snapshot"],
      ["native_oauth_cancel", { attemptId: snapshot.attemptId }],
    ])
  })

  it("keeps native cleanup in the deferred account composition", () => {
    const communityLayout = rawContractInput0
    const communityClient = rawContractInput1

    expect(communityLayout).not.toContain("getSession")
    expect(communityClient).toContain("const session = useSession()")
    expect(communityClient).toContain('import("./community-authenticated-entry")')
    expect(authenticatedEntry).toContain("<AuthenticatedNativeOauthCleanup />")
    expect(communityClient.indexOf("if (!currentUser)")).toBeLessThan(
      communityClient.indexOf("<entry.Component"),
    )
  })
})
