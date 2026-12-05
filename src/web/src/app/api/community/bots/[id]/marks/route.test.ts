import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const getBotOwnedBy = vi.fn()
const listAccessVisibleAnchorScopeForUser = vi.fn()
const listMarksForUser = vi.fn()
const getChannelsByIds = vi.fn()
const getServersByIds = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityBot: { getBotOwnedBy: (...args: unknown[]) => getBotOwnedBy(...args) },
      communityAgentInbox: {
        listAccessVisibleAnchorScopeForUser: (...args: unknown[]) =>
          listAccessVisibleAnchorScopeForUser(...args),
      },
      communityMessageMark: {
        listMarksForUser: (...args: unknown[]) => listMarksForUser(...args),
      },
      communityChannel: {
        getChannelsByIds: (...args: unknown[]) => getChannelsByIds(...args),
      },
      communityServer: {
        getServersByIds: (...args: unknown[]) => getServersByIds(...args),
      },
    },
  }
})

let isAuthed = true
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {
    if (!isAuthed) {
      const { NextResponse } = require("next/server")
      return NextResponse.json({ error: "unauthorized" }, { status: 401 })
    }
    return ({ context: { env: { DB: {} }, userId: "owner_1" } })
  } },
}))
vi.mock("@/lib/middleware/helpers", () => {
  const { NextResponse } = require("next/server")
  return {
    writeJSON: (data: unknown) => NextResponse.json(data),
    writeError: (message: string, status: number) =>
      NextResponse.json({ error: message }, { status }),
  }
})

import { GET } from "./route"

const request = () => new NextRequest("http://localhost/api/community/bots/bot_1/marks")
const context = () => ({ params: Promise.resolve({ id: "bot_1" }) }) as any

describe("GET /api/community/bots/[id]/marks", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isAuthed = true
    getBotOwnedBy.mockResolvedValue({ id: "bot_1", ownerUserId: "owner_1" })
    listAccessVisibleAnchorScopeForUser.mockResolvedValue({
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
      anchorChannelIds: ["channel_1"],
    })
    listMarksForUser.mockResolvedValue([])
    getChannelsByIds.mockResolvedValue([])
    getServersByIds.mockResolvedValue([])
  })

  it("returns 401 before reading bot ownership, visibility scope, or marks", async () => {
    isAuthed = false
    const response = await GET(request(), context())

    expect(response.status).toBe(401)
    expect(getBotOwnedBy).not.toHaveBeenCalled()
    expect(listAccessVisibleAnchorScopeForUser).not.toHaveBeenCalled()
    expect(listMarksForUser).not.toHaveBeenCalled()
  })

  it("returns owner-scoped 404 before reading another bot's visibility scope or marks", async () => {
    getBotOwnedBy.mockResolvedValue(null)
    const response = await GET(request(), context())

    expect(response.status).toBe(404)
    expect(getBotOwnedBy).toHaveBeenCalledWith(expect.anything(), "bot_1", "owner_1")
    expect(listAccessVisibleAnchorScopeForUser).not.toHaveBeenCalled()
    expect(listMarksForUser).not.toHaveBeenCalled()
  })

  it("returns an empty queue cleanly when the bot has no accessible anchor channels", async () => {
    listAccessVisibleAnchorScopeForUser.mockResolvedValue({
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
      anchorChannelIds: [],
    })

    const response = await GET(request(), context())

    expect(response.status).toBe(200)
    expect(listAccessVisibleAnchorScopeForUser).toHaveBeenCalledWith(expect.anything(), "bot_1")
    expect(listMarksForUser).not.toHaveBeenCalled()
    expect(getChannelsByIds).not.toHaveBeenCalled()
    expect(getServersByIds).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toEqual({ marked: [] })
  })

  it("returns an empty queue without resolving channel or server metadata when no visible marks exist", async () => {
    const response = await GET(request(), context())

    expect(response.status).toBe(200)
    expect(listAccessVisibleAnchorScopeForUser).toHaveBeenCalledWith(expect.anything(), "bot_1")
    expect(listMarksForUser).toHaveBeenCalledWith(expect.anything(), "bot_1", {
      limit: 50,
      visibleAnchorChannelIds: ["channel_1"],
    })
    expect(getChannelsByIds).not.toHaveBeenCalled()
    expect(getServersByIds).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toEqual({ marked: [] })
  })

  it("scopes marks by accessible anchors and preserves server channels, threads, DMs, and group DMs", async () => {
    listAccessVisibleAnchorScopeForUser.mockResolvedValue({
      topLevelServerChannels: [
        { id: "channel_1", type: "text", serverId: "server_1", parentChannelId: null, archived: 0 },
      ],
      dmAndGroupChannels: [
        { id: "dm_channel", type: "dm", serverId: null, parentChannelId: null },
        { id: "group_channel", type: "group_dm", serverId: null, parentChannelId: null },
      ],
      anchorChannelIds: ["channel_1", "dm_channel", "group_channel"],
    })
    listMarksForUser.mockImplementation(async (_db, _userId, opts: { visibleAnchorChannelIds?: string[] }) => {
      const allowed = new Set(opts.visibleAnchorChannelIds ?? [])
      const allRows = [
        {
          anchorId: "channel_1",
          row: {
            mark: {
              id: "mark_1",
              channelId: "channel_1",
              note: "Drafting the updated card layout",
              createdAt: "2026-09-04T00:05:00.000Z",
              updatedAt: "2026-09-04T00:12:00.000Z",
            },
            message: {
              id: "message_1",
              content: "Ship the sticker",
              seq: 42,
              createdAt: "2026-09-04T00:00:00.000Z",
            },
            author: {
              id: "author_1",
              name: "Gus",
              image: null,
              avatarVersion: 0,
            },
          },
        },
        {
          anchorId: "channel_1",
          row: {
            mark: {
              id: "thread_mark",
              channelId: "thread_1",
              note: "Waiting on review",
              createdAt: "2026-09-04T00:04:00.000Z",
              updatedAt: null,
            },
            message: {
              id: "thread_message",
              content: "Thread follow-up",
              seq: 2,
              createdAt: "2026-09-04T00:03:00.000Z",
            },
            author: {
              id: "author_1",
              name: "Gus",
              image: null,
              avatarVersion: 0,
            },
          },
        },
        {
          anchorId: "dm_channel",
          row: {
            mark: {
              id: "dm_mark",
              channelId: "dm_channel",
              note: null,
              createdAt: "2026-09-04T00:02:00.000Z",
              updatedAt: null,
            },
            message: {
              id: "dm_message",
              content: "Follow up in DM",
              seq: 3,
              createdAt: "2026-09-04T00:01:00.000Z",
            },
            author: {
              id: "author_1",
              name: "Gus",
              image: null,
              avatarVersion: 0,
            },
          },
        },
        {
          anchorId: "group_channel",
          row: {
            mark: {
              id: "group_mark",
              channelId: "group_channel",
              note: "Coordinate launch",
              createdAt: "2026-09-04T00:01:30.000Z",
              updatedAt: null,
            },
            message: {
              id: "group_message",
              content: "Group checklist",
              seq: 5,
              createdAt: "2026-09-04T00:00:30.000Z",
            },
            author: {
              id: "author_1",
              name: "Gus",
              image: null,
              avatarVersion: 0,
            },
          },
        },
        {
          anchorId: "former_channel",
          row: {
            mark: {
              id: "stale_mark",
              channelId: "former_channel",
              note: null,
              createdAt: "2026-09-03T00:00:00.000Z",
              updatedAt: null,
            },
            message: {
              id: "stale_message",
              content: "Follow up after leaving",
              seq: 7,
              createdAt: "2026-09-03T00:00:00.000Z",
            },
            author: {
              id: "author_2",
              name: "Former teammate",
              image: null,
              avatarVersion: 0,
            },
          },
        },
      ]
      return allRows.filter((entry) => allowed.has(entry.anchorId)).map((entry) => entry.row)
    })
    getChannelsByIds.mockResolvedValue([
      { id: "channel_1", name: "ship-room", serverId: "server_1", parentChannelId: null },
      { id: "thread_1", name: "release-thread", serverId: "server_1", parentChannelId: "channel_1" },
      { id: "dm_channel", name: null, serverId: null, parentChannelId: null },
      { id: "group_channel", name: "Launch Squad", serverId: null, parentChannelId: null },
    ])
    getServersByIds.mockResolvedValue([{ id: "server_1", name: "Alook" }])

    const response = await GET(request(), context())

    expect(response.status).toBe(200)
    expect(listAccessVisibleAnchorScopeForUser).toHaveBeenCalledWith(expect.anything(), "bot_1")
    expect(listMarksForUser).toHaveBeenCalledWith(expect.anything(), "bot_1", {
      limit: 50,
      visibleAnchorChannelIds: ["channel_1", "dm_channel", "group_channel"],
    })
    expect(getChannelsByIds).toHaveBeenCalledWith(expect.anything(), [
      "channel_1",
      "thread_1",
      "dm_channel",
      "group_channel",
    ])
    expect(getServersByIds).toHaveBeenCalledWith(expect.anything(), ["server_1"])
    await expect(response.json()).resolves.toEqual({
      marked: [
        {
          id: "mark_1",
          server: "Alook",
          serverId: "server_1",
          channel: "ship-room",
          channelId: "channel_1",
          parentChannelId: null,
          note: "Drafting the updated card layout",
          markedAt: "2026-09-04T00:05:00.000Z",
          noteUpdatedAt: "2026-09-04T00:12:00.000Z",
          m: {
            id: "message_1",
            authorId: "author_1",
            authorName: "Gus",
            authorAvatar: "G",
            authorAvatarVersion: 0,
            content: "Ship the sticker",
            seq: 42,
            createdAt: "2026-09-04T00:00:00.000Z",
          },
        },
        {
          id: "thread_mark",
          server: "Alook",
          serverId: "server_1",
          channel: "release-thread",
          channelId: "thread_1",
          parentChannelId: "channel_1",
          note: "Waiting on review",
          markedAt: "2026-09-04T00:04:00.000Z",
          noteUpdatedAt: null,
          m: {
            id: "thread_message",
            authorId: "author_1",
            authorName: "Gus",
            authorAvatar: "G",
            authorAvatarVersion: 0,
            content: "Thread follow-up",
            seq: 2,
            createdAt: "2026-09-04T00:03:00.000Z",
          },
        },
        {
          id: "dm_mark",
          server: "",
          serverId: null,
          channel: "",
          channelId: "dm_channel",
          parentChannelId: null,
          note: null,
          markedAt: "2026-09-04T00:02:00.000Z",
          noteUpdatedAt: null,
          m: {
            id: "dm_message",
            authorId: "author_1",
            authorName: "Gus",
            authorAvatar: "G",
            authorAvatarVersion: 0,
            content: "Follow up in DM",
            seq: 3,
            createdAt: "2026-09-04T00:01:00.000Z",
          },
        },
        {
          id: "group_mark",
          server: "",
          serverId: null,
          channel: "Launch Squad",
          channelId: "group_channel",
          parentChannelId: null,
          note: "Coordinate launch",
          markedAt: "2026-09-04T00:01:30.000Z",
          noteUpdatedAt: null,
          m: {
            id: "group_message",
            authorId: "author_1",
            authorName: "Gus",
            authorAvatar: "G",
            authorAvatarVersion: 0,
            content: "Group checklist",
            seq: 5,
            createdAt: "2026-09-04T00:00:30.000Z",
          },
        },
      ],
    })
  })

  it("returns an empty location suffix for a DM without a channel name or server lookup", async () => {
    listAccessVisibleAnchorScopeForUser.mockResolvedValue({
      topLevelServerChannels: [],
      dmAndGroupChannels: [
        { id: "dm_channel", type: "dm", serverId: null, parentChannelId: null },
      ],
      anchorChannelIds: ["dm_channel"],
    })
    listMarksForUser.mockResolvedValue([{
      mark: { id: "dm_mark", channelId: "dm_channel" },
      message: {
        id: "dm_message",
        content: "Follow up in DM",
        seq: 3,
        createdAt: "2026-09-04T00:00:00.000Z",
      },
      author: {
        id: "author_1",
        name: "Gus",
        image: null,
        avatarVersion: 0,
      },
    }])
    getChannelsByIds.mockResolvedValue([{
      id: "dm_channel",
      name: null,
      serverId: null,
      parentChannelId: null,
    }])

    const response = await GET(request(), context())

    expect(response.status).toBe(200)
    expect(getServersByIds).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toMatchObject({
      marked: [{
        id: "dm_mark",
        server: "",
        serverId: null,
        channel: "",
        channelId: "dm_channel",
      }],
    })
  })
})
