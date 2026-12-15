import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "@alook/shared/db"

const mockGetReadableAttachmentById = vi.fn()
const mockListUserServers = vi.fn()
const mockListGroupDMs = vi.fn()
const mockListChannelsForMember = vi.fn()
const mockListCategoriesByServer = vi.fn()

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityAttachment: {
        ...actual.queries.communityAttachment,
        getReadableAttachmentById: (...args: unknown[]) => mockGetReadableAttachmentById(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        listUserServers: (...args: unknown[]) => mockListUserServers(...args),
      },
      communityGroupDm: {
        ...actual.queries.communityGroupDm,
        listGroupDMs: (...args: unknown[]) => mockListGroupDMs(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listServerChannelsForViewerBatch: (...args: unknown[]) => mockListChannelsForMember(...args),
      },
      communityCategory: {
        ...actual.queries.communityCategory,
        listCategoriesByServers: (...args: unknown[]) => mockListCategoriesByServer(...args),
      },
    },
  }
})

import { authorizeAttachment } from "./attachment-media"
import { listBotServerChannels } from "./list-channels"

const fakeDb = { kind: "db" } as unknown as Database

describe("API services D1 retry resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("retries transient SQLITE_BUSY_SNAPSHOT errors in authorizeAttachment", async () => {
    const attachmentRow = { id: "att-1", channelId: "ch-1", filename: "a.png" }
    mockGetReadableAttachmentById
      .mockRejectedValueOnce(new Error("D1_ERROR: SQLITE_BUSY_SNAPSHOT: database is locked"))
      .mockResolvedValueOnce(attachmentRow)

    const result = await authorizeAttachment({ userId: "u-1" }, fakeDb, "att-1")

    expect(result).toEqual({ ok: true, row: attachmentRow })
    expect(mockGetReadableAttachmentById).toHaveBeenCalledTimes(2)
  })

  it("retries transient SQLITE_BUSY_SNAPSHOT errors across listBotServerChannels queries", async () => {
    mockListUserServers
      .mockRejectedValueOnce(new Error("D1_ERROR: SQLITE_BUSY_SNAPSHOT: database is locked"))
      .mockResolvedValueOnce([
        { id: "srv-1", name: "Alook", discriminator: "1234", icon: null, role: "member" },
      ])
    mockListGroupDMs
      .mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"))
      .mockResolvedValueOnce([])
    mockListChannelsForMember
      .mockRejectedValueOnce(new Error("SQLITE_BUSY_SNAPSHOT"))
      .mockResolvedValueOnce(new Map([["srv-1", [{ id: "ch-1", name: "general", type: "text", categoryId: null }]]]))
    mockListCategoriesByServer
      .mockRejectedValueOnce(new Error("SQLITE_BUSY"))
      .mockResolvedValueOnce(new Map())

    const summary = await listBotServerChannels(fakeDb, "bot-1")

    expect(summary.servers).toEqual([
      { id: "srv-1", name: "Alook", handle: "Alook#1234", icon: null, canLeave: true },
    ])
    expect(summary.groups).toHaveLength(1)
    expect(summary.groups[0]?.channels).toHaveLength(1)
    expect(mockListUserServers).toHaveBeenCalledTimes(2)
    expect(mockListGroupDMs).toHaveBeenCalledTimes(2)
    expect(mockListChannelsForMember).toHaveBeenCalledTimes(2)
    expect(mockListCategoriesByServer).toHaveBeenCalledTimes(2)
  })
})
