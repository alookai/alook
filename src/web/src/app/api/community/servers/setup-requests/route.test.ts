import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  actor: { kind: "bot", userId: "requester", ownerUserId: "owner", machineId: "machine", isActive: true } as Record<string, unknown>,
  submit: vi.fn(),
  get: vi.fn(),
  decide: vi.fn(),
  dispatch: vi.fn(),
  complete: vi.fn(),
  broadcast: vi.fn(),
}))

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/middleware/community-actor", async () => {
  const actual = await vi.importActual<typeof import("@/lib/middleware/community-actor")>("@/lib/middleware/community-actor")
  return { ...actual, communityActorPolicy: () => ({ resolve: async () => ({ context: { env: { DB: {} }, actor: mocks.actor } }) }) }
})
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      user: { ...actual.queries.user, getUserPublic: async () => ({ name: "Owner", discriminator: "0001" }) },
      communityServerSetup: {
        ...actual.queries.communityServerSetup,
        submitServerSetupRequest: (...args: unknown[]) => mocks.submit(...args),
        getServerSetupRequest: (...args: unknown[]) => mocks.get(...args),
        decideServerSetupRequest: (...args: unknown[]) => mocks.decide(...args),
      },
    },
  }
})
vi.mock("@/lib/community/message-dispatcher", () => ({ dispatchCommittedMessage: (...args: unknown[]) => mocks.dispatch(...args) }))
vi.mock("@/lib/community/fanout", () => ({ broadcastToUserSafe: (...args: unknown[]) => mocks.broadcast(...args) }))
vi.mock("@/lib/community/server-setup.server", async () => ({
  ...(await vi.importActual<typeof import("@/lib/community/server-setup.server")>("@/lib/community/server-setup.server")),
  completeServerSetupApproval: (...args: unknown[]) => mocks.complete(...args),
}))

import { POST } from "./route"
import { PATCH } from "./[id]/route"
import { ServerSetupError } from "@alook/shared"

const spec = {
  name: "Growth Lab",
  slug: "growth-lab",
  description: "Weekly experiments",
  reason: "Keep experiments organized",
  members: [
    { userId: "owner", name: "Owner", discriminator: "0001", image: null, avatarVersion: 0, isBot: false, isOwner: true },
    { userId: "requester", name: "Mireille", discriminator: "0002", image: null, avatarVersion: 0, isBot: true },
  ],
  categories: [{ name: "Public", private: false, channels: [{ name: "ideas", type: "text" as const }] }],
}
const row = {
  id: "request",
  requesterId: "requester",
  ownerId: "owner",
  channelId: "dm",
  messageId: "card",
  status: "pending" as const,
  spec,
  result: null,
  decisionNonce: null,
  createdAt: "2026-12-02T09:00:00.000Z",
  resolvedAt: null,
}
const proposal = {
  requestId: "request",
  name: "Growth Lab",
  description: "Weekly experiments",
  reason: "Keep experiments organized",
  channels: [{ name: "ideas", type: "text" }],
}
const req = (body: unknown, method = "POST") =>
  new NextRequest("http://local/api/community/servers/setup-requests", { method, body: JSON.stringify(body) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.actor = { kind: "bot", userId: "requester", ownerUserId: "owner", machineId: "machine", isActive: true }
  mocks.submit.mockResolvedValue({ row, isNew: true })
  mocks.get.mockResolvedValue(row)
})

describe("server setup request API routes", () => {
  it("submits as bot, dispatches once, and deduplicates retries", async () => {
    const response = await POST(req(proposal))
    expect(response.status).toBe(201)
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.anything(), "card")
    expect(await response.json()).toMatchObject({
      kind: "server_setup_request",
      requestId: "request",
      status: "pending",
      serverName: "Growth Lab",
      channelCount: 1,
      memberCount: 2,
      dmRef: "/.dm/Owner#0001",
    })

    mocks.submit.mockResolvedValue({ row, isNew: false })
    const dup = await POST(req(proposal))
    expect(dup.status).toBe(200)
    expect(mocks.dispatch).toHaveBeenCalledTimes(1)
  })

  it("rejects blank reason, human submission, bot approval, and surfaces typed errors", async () => {
    const blank = await POST(req({ ...proposal, reason: "  " }))
    expect(blank.status).toBe(400)
    expect(await blank.json()).toMatchObject({ code: "REASON_REQUIRED", field: "reason" })

    mocks.submit.mockRejectedValueOnce(new ServerSetupError("BOT_NOT_FOUND", "Owned bot not found", 404))
    const missing = await POST(req(proposal))
    expect(missing.status).toBe(404)

    mocks.actor = { kind: "human", userId: "owner", isBot: false }
    expect((await POST(req(proposal))).status).toBe(403)

    mocks.actor = { kind: "bot", userId: "requester", ownerUserId: "owner" }
    expect((await PATCH(req({ decision: "approve" }, "PATCH"), { params: { id: "request" } })).status).toBe(403)
  })

  it("approves as human owner, completes approval fanout, and broadcasts MESSAGE_UPDATED", async () => {
    mocks.actor = { kind: "human", userId: "owner", isBot: false }
    const created = {
      id: "server-1",
      name: "growth-lab",
      discriminator: "1234",
      handle: "growth-lab#1234",
      defaultChannelId: "chan-1",
      channels: [{ id: "chan-1", name: "ideas", type: "text" as const, ref: "/growth-lab#1234/ideas", visibility: "public" as const }],
    }
    mocks.decide.mockResolvedValue({
      row: { ...row, status: "approved", result: created, resolvedAt: "2026-12-02T09:01:00.000Z" },
      changed: true,
      joinedMembers: [],
    })

    const res = await PATCH(req({ decision: "approve" }, "PATCH"), { params: { id: "request" } })
    expect(res.status).toBe(200)
    expect(mocks.complete).toHaveBeenCalledOnce()
    expect(mocks.broadcast).toHaveBeenCalledWith(
      "owner",
      expect.objectContaining({ type: "community:message.updated", messageId: "card", serverSetup: expect.objectContaining({ status: "approved" }) }),
    )
  })
})
