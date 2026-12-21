import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AppEnv } from "../../types"

const mockGetMachineByIdForUser = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetOwnedAttachmentById = vi.fn()
const mockUploadAndPersistAttachment = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockWsDoFetch = vi.fn()
const mockGetPrimaryDb = vi.fn((..._args: unknown[]) => ({}))
const mockGetDb = vi.fn((..._args: unknown[]) => ({}))

let currentActor: Record<string, unknown> | null = null
let currentDaemonAuth: { userId: string; machineId: string } | null = null

vi.mock("@alook/shared/db", () => ({
  queries: {
    communityMachine: { getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args) },
    communityBot: { getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args) },
    user: { getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args) },
    communityAttachment: { getOwnedAttachmentById: (...args: unknown[]) => mockGetOwnedAttachmentById(...args) },
  },
}))
vi.mock("../../middleware/auth", () => ({
  requireCommunityActor: () => async (c: any, next: any) => {
    if (!currentActor) return c.json({ error: "unauthorized" }, 401)
    c.set("actor", currentActor); await next()
  },
  requireDaemonAuth: () => async (c: any, next: any) => {
    if (!currentDaemonAuth) return c.json({ error: "unauthorized" }, 401)
    c.set("daemonAuth", currentDaemonAuth); await next()
  },
}))
vi.mock("../../services/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
vi.mock("../../services/attachment-upload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/attachment-upload")>()
  return {
    ...actual,
    uploadAndPersistAttachment: (...args: unknown[]) => mockUploadAndPersistAttachment(...args),
  }
})
vi.mock("../../services/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args) }))
vi.mock("../../services/ws-do-client", () => ({ wsDoFetch: (...args: unknown[]) => mockWsDoFetch(...args) }))

import { machineRemoteClonesRoutes } from "./remote-clones"

const SAME_HOST_HINT =
  "This machine is on the same physical computer as you — it's the same as your local clones. Use your local group chat (/.local/clones without --machine) instead."

const PUB_A = "A".repeat(43)
const SAMPLE_ENV = { epk: PUB_A, iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" }

function makeApp() {
  return new Hono<AppEnv>().route("/api/community/machines", machineRemoteClonesRoutes)
}

function makeEnv(r2Body?: Uint8Array | null) {
  return {
    DB: {},
    COMMUNITY_MEDIA: {
      get: vi.fn(async () => (r2Body ? { body: new ReadableStream({ start(ctrl) { ctrl.enqueue(r2Body); ctrl.close() } }) } : null)),
    },
  } as any
}

describe("POST /api/community/machines/:id/local-clones/tunnel & remote clone attachments", () => {
  const postTunnel = (machineId: string, body: unknown = { requestId: "req_1", envelope: SAMPLE_ENV }) =>
    makeApp().fetch(
      new Request(`http://localhost/api/community/machines/${machineId}/local-clones/tunnel`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }),
      makeEnv(),
    )

  beforeEach(() => {
    vi.clearAllMocks()
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true }
    currentDaemonAuth = { userId: "owner_1", machineId: "cm_B" }
    mockGetMachineByIdForUser.mockImplementation(async (_db: unknown, _owner: string, id: string) =>
      id === "cm_A"
        ? { id: "cm_A", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_A, hostFingerprint: "a".repeat(64) }) }
        : id === "cm_B"
          ? { id: "cm_B", status: "online", metadata: JSON.stringify({ e2eePubKey: "B".repeat(43), hostFingerprint: "b".repeat(64) }) }
          : id === "cm_A2"
            ? { id: "cm_A2", status: "online", metadata: JSON.stringify({ e2eePubKey: "C".repeat(43), hostFingerprint: "a".repeat(64) }) }
            : null,
    )
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_1", name: "Elwira", discriminator: "8700", isActive: true, allowRemoteMachines: true, machineId: "cm_A" })
    mockGetUserPublic.mockResolvedValue({ id: "owner_1", name: "gus", discriminator: "1813" })
    mockCheckRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
    mockUploadAndPersistAttachment.mockResolvedValue(Response.json({ id: "att_1", filename: "report.txt", contentType: "text/plain", size: 64 }))
    mockWsDoFetch.mockResolvedValue(Response.json({ type: "machine:tunnel_res", requestId: "req_1", status: 200, envelope: SAMPLE_ENV }, { status: 200 }))
  })

  it("rejects non-bot, delegated human, inactive bot, self-machine, oversized body, and disabled allowRemoteMachines", async () => {
    currentActor = { kind: "human", userId: "owner_1" }
    expect((await postTunnel("cm_B")).status).toBe(403)
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true, delegatedByUserId: "owner_1" }
    expect((await postTunnel("cm_B")).status).toBe(403)
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: false }
    expect((await postTunnel("cm_B")).status).toBe(403)

    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true }
    expect((await postTunnel("cm_A")).status).toBe(400)
    expect((await postTunnel("bad_id")).status).toBe(400)
    const sameHost = await postTunnel("cm_A2")
    expect(sameHost.status).toBe(400)
    await expect(sameHost.json()).resolves.toMatchObject({
      code: "SAME_HOST_FORBIDDEN",
      hint: SAME_HOST_HINT,
    })
    expect((await postTunnel("cm_B", { requestId: "req_big", envelope: { ...SAMPLE_ENV, ct: "x".repeat(780 * 1024) } })).status).toBe(413)

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", name: "Elwira", discriminator: "8700", isActive: true, allowRemoteMachines: false, machineId: "cm_A" })
    const dis = await postTunnel("cm_B")
    expect(dis.status).toBe(403)
    await expect(dis.json()).resolves.toMatchObject({ code: "REMOTE_MACHINES_DISABLED" })
    expect(mockWsDoFetch).not.toHaveBeenCalled()
  })

  it("enforces owner isolation (404), offline (503), missing source E2EE key (409), invalid status (502), and uses getPrimaryDb", async () => {
    mockGetMachineByIdForUser.mockResolvedValueOnce(null)
    expect((await postTunnel("cm_other")).status).toBe(404)
    expect(mockGetPrimaryDb).toHaveBeenCalled()
    expect(mockGetDb).not.toHaveBeenCalled()

    mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "cm_B", status: "offline", metadata: null })
    expect((await postTunnel("cm_B")).status).toBe(503)

    mockGetMachineByIdForUser.mockImplementationOnce(async () => ({ id: "cm_B", status: "online" }))
      .mockImplementationOnce(async () => ({ id: "cm_A", status: "online", metadata: null }))
    const noKey = await postTunnel("cm_B")
    expect(noKey.status).toBe(409)
    await expect(noKey.json()).resolves.toMatchObject({ code: "E2EE_KEY_UNAVAILABLE" })

    mockWsDoFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect((await postTunnel("cm_B")).status).toBe(502)

    const ok = await postTunnel("cm_B")
    expect(ok.status).toBe(200)
    const forwarded = JSON.parse(mockWsDoFetch.mock.calls.at(-1)![2].body)
    expect(forwarded).toMatchObject({
      type: "machine:tunnel_req", requestId: "req_1", kind: "rpc", agentId: "bot_1",
      sourceMachineId: "cm_A", sourcePubKey: PUB_A, envelope: SAMPLE_ENV,
      mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", ownerHandle: "gus#1813" },
    })
    expect(typeof forwarded.mainBot.authorizedAt).toBe("number")
  })

  it("scopes remote clone attachment upload/download to owner + bot + allowRemoteMachines + different physical host", async () => {
    const app = makeApp()
    const form = new FormData()
    form.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "text/plain" }), "report.txt")

    const up = await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments", {
      method: "POST", headers: { "x-alook-remote-bot-id": "bot_1" }, body: form,
    }), makeEnv())
    expect(up.status).toBe(200)
    expect(mockUploadAndPersistAttachment).toHaveBeenCalledWith(
      expect.any(Request),
      expect.anything(),
      expect.anything(),
      "bot_1",
      "application/octet-stream",
      { uploadScope: "remote_clone", remoteMachineId: "cm_B" },
    )

    // Download uses getPrimaryDb, enforces uploadScope='remote_clone' + remoteMachineId='cm_B', and streams with original content-type + x-alook-filename
    mockGetPrimaryDb.mockClear(); mockGetDb.mockClear()
    mockGetOwnedAttachmentById.mockResolvedValueOnce({
      id: "att_1",
      r2Key: "k/1",
      filename: "report.txt",
      contentType: "text/plain",
      size: 4,
      uploadScope: "remote_clone",
      remoteMachineId: "cm_B",
    })
    const dl = await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments/att_1", {
      method: "GET", headers: { "x-alook-remote-bot-id": "bot_1" },
    }), makeEnv(new Uint8Array([9, 8, 7, 6])))
    expect(dl.status).toBe(200)
    expect(mockGetOwnedAttachmentById).toHaveBeenCalledWith(
      expect.anything(),
      "att_1",
      "bot_1",
      { uploadScope: "remote_clone", remoteMachineId: "cm_B" },
    )
    expect(dl.headers.get("content-type")).toBe("text/plain")
    expect(dl.headers.get("x-alook-filename")).toBe("report.txt")
    expect(dl.headers.get("cache-control")).toBe("private, no-store")
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7, 6]))
    expect(mockGetPrimaryDb).toHaveBeenCalled()
    expect(mockGetDb).not.toHaveBeenCalled()

    // Reject historical cloud attachments ('bot'/'human'/'work_thread') and cross-machine ('cm_C') attachments with 404
    for (const leakedRow of [
      { id: "att_cloud_bot", r2Key: "k/2", filename: "secret.txt", contentType: "text/plain", size: 4, uploadScope: "bot", remoteMachineId: null },
      { id: "att_cloud_human", r2Key: "k/3", filename: "dm.txt", contentType: "text/plain", size: 4, uploadScope: "human", remoteMachineId: null },
      { id: "att_other_machine", r2Key: "k/4", filename: "other.txt", contentType: "text/plain", size: 4, uploadScope: "remote_clone", remoteMachineId: "cm_C" },
    ]) {
      mockGetOwnedAttachmentById.mockResolvedValueOnce(leakedRow)
      const blocked = await app.fetch(
        new Request(`http://localhost/api/community/machines/self/local-clones/attachments/${leakedRow.id}`, {
          method: "GET", headers: { "x-alook-remote-bot-id": "bot_1" },
        }),
        makeEnv(new Uint8Array([1, 2, 3, 4])),
      )
      expect(blocked.status).toBe(404)
      await expect(blocked.json()).resolves.toMatchObject({
        code: "ATTACHMENT_NOT_FOUND",
        hint: "Have the main bot re-upload this file with `message attachment upload --target /.local/<machineId> --file <path>` and resend with `-a <new_id>`.",
      })
    }

    // Reject cross-owner (404), disabled allowRemoteMachines (403), unbound bot (403), self-machine (400), same physical host (400 SAME_HOST_FORBIDDEN)
    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    expect((await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments/att_1", { headers: { "x-alook-remote-bot-id": "bot_x" } }), makeEnv())).status).toBe(404)
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: true, allowRemoteMachines: false, machineId: "cm_A" })
    expect((await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments/att_1", { headers: { "x-alook-remote-bot-id": "bot_1" } }), makeEnv())).status).toBe(403)
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: true, allowRemoteMachines: true, machineId: null })
    const unbound = await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments/att_1", { headers: { "x-alook-remote-bot-id": "bot_1" } }), makeEnv())
    expect(unbound.status).toBe(403)
    await expect(unbound.json()).resolves.toMatchObject({ code: "BOT_UNBOUND" })
    currentDaemonAuth = { userId: "owner_1", machineId: "cm_A" }
    expect((await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments/att_1", { headers: { "x-alook-remote-bot-id": "bot_1" } }), makeEnv())).status).toBe(400)
    currentDaemonAuth = { userId: "owner_1", machineId: "cm_A2" }
    const sameHostAtt = await app.fetch(new Request("http://localhost/api/community/machines/self/local-clones/attachments/att_1", { headers: { "x-alook-remote-bot-id": "bot_1" } }), makeEnv())
    expect(sameHostAtt.status).toBe(400)
    await expect(sameHostAtt.json()).resolves.toMatchObject({
      code: "SAME_HOST_FORBIDDEN",
      hint: SAME_HOST_HINT,
    })
  })
})
