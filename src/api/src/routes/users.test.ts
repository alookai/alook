import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeHumanHeaders,
  makeHumanSession,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockGetPrimaryDb = vi.fn((..._args: unknown[]) => ({ kind: "primary-db" }))
const mockGetSessionWithUserByToken = vi.fn()
const mockGetAccountReadStateSnapshot = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args) },
    communityReadState: { getAccountReadStateSnapshot: (...args: unknown[]) => mockGetAccountReadStateSnapshot(...args) },
  }),
)

import { app } from "../app"

const SECRET = "read-state-test-secret"
const testEnv = { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as ApiEnv
const HEADERS = makeHumanHeaders(SECRET, "tok_rs")

describe("GET /api/community/users/me/read-state", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "u1", email: "u@example.test" }),
    )
  })

  it("returns durable revision and complete read-state rows using primary DB", async () => {
    const readStates = [{
      channelId: "c1",
      lastReadMessageId: "m7",
      lastReadAt: "2026-08-24T00:00:00.000Z",
      lastReadSeq: 7,
    }]
    mockGetAccountReadStateSnapshot.mockResolvedValue({ revision: 12, readStates })

    const res = await app.request(
      "https://alook.ai/api/community/users/me/read-state",
      { headers: HEADERS },
      testEnv,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    await expect(res.json()).resolves.toEqual({ revision: 12, readStates })
    expect(mockGetAccountReadStateSnapshot).toHaveBeenCalledWith({ kind: "primary-db" }, "u1")
  })

  it("forwards valid sinceRevision for incremental delta sync and ignores malformed values", async () => {
    mockGetAccountReadStateSnapshot.mockResolvedValueOnce({
      revision: 13,
      mode: "delta",
      readStates: [{
        channelId: "c2",
        lastReadMessageId: "m9",
        lastReadAt: "2026-08-24T00:01:00.000Z",
        lastReadSeq: 9,
      }],
    })
    const deltaRes = await app.request(
      "https://alook.ai/api/community/users/me/read-state?sinceRevision=12",
      { headers: HEADERS },
      testEnv,
    )
    expect(deltaRes.status).toBe(200)
    await expect(deltaRes.json()).resolves.toMatchObject({ revision: 13, mode: "delta" })
    expect(mockGetAccountReadStateSnapshot).toHaveBeenCalledWith(
      { kind: "primary-db" },
      "u1",
      { sinceRevision: 12 },
    )

    mockGetAccountReadStateSnapshot.mockResolvedValueOnce({ revision: 13, readStates: [] })
    await app.request(
      "https://alook.ai/api/community/users/me/read-state?sinceRevision=-1",
      { headers: HEADERS },
      testEnv,
    )
    expect(mockGetAccountReadStateSnapshot).toHaveBeenLastCalledWith({ kind: "primary-db" }, "u1")
  })

  it("rejects unauthenticated and missing-contract requests", async () => {
    const noContract = await app.request(
      "https://alook.ai/api/community/users/me/read-state",
      { headers: { Cookie: HEADERS.Cookie } },
      testEnv,
    )
    expect(noContract.status).toBe(400)

    const unauth = await app.request(
      "https://alook.ai/api/community/users/me/read-state",
      { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      testEnv,
    )
    expect(unauth.status).toBe(401)
    expect(mockGetAccountReadStateSnapshot).not.toHaveBeenCalled()
  })
})
