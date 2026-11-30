import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const mockListBotsForOwner = vi.fn()
const mockGetBotDailyTokenUsageForOwner = vi.fn()

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityBot: {
        ...actual.queries.communityBot,
        listBotsForOwner: (...args: unknown[]) => mockListBotsForOwner(...args),
        getBotDailyTokenUsageForOwner: (...args: unknown[]) => mockGetBotDailyTokenUsageForOwner(...args),
      },
    },
  }
})

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } }),
  },
}))

vi.mock("@/lib/middleware/helpers", async () => {
  const { NextResponse } = await import("next/server")
  const actual = await vi.importActual<typeof import("@/lib/middleware/helpers")>("@/lib/middleware/helpers")
  return {
    ...actual,
    writeJSON: (data: unknown, status = 200) => NextResponse.json(data, { status }),
  }
})

import { GET } from "./route"
import { tokenUsageDayWindow } from "@/lib/community/bots.server"

const ctx = { params: Promise.resolve({}) }
const getReq = () => new NextRequest("http://localhost/api/community/bots/usage", { method: "GET" })

function catalogBot(id: string, runtime: string) {
  return {
    id,
    name: id,
    discriminator: "0001",
    description: "",
    image: null,
    avatarVersion: 0,
    machineId: "m1",
    runtime,
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 1,
    isActive: true,
    presence: "online",
    ownerUserId: "u1",
    tokenUsageTimeZone: null as string | null,
  }
}

describe("GET /api/community/bots/usage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListBotsForOwner.mockResolvedValue([])
    mockGetBotDailyTokenUsageForOwner.mockResolvedValue(new Map())
  })

  it("returns an empty usage map when the owner has no bots", async () => {
    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ usageByBotId: {} })
  })

  it("returns 30 oldest-to-newest usage days with nullable metrics and capability", async () => {
    const today = new Date().toISOString().slice(0, 10)
    mockListBotsForOwner.mockResolvedValue([
      catalogBot("bot_claude", "claude"),
      catalogBot("bot_codex", "codex-cli"),
      catalogBot("bot_cursor", "cursor"),
      catalogBot("bot_antigravity", "antigravity"),
      catalogBot("bot_agy", "agy"),
      catalogBot("bot_grok", "grok"),
      catalogBot("bot_opencode", "opencode"),
      catalogBot("bot_pi", "pi"),
      catalogBot("bot_unknown", "custom"),
    ])
    mockGetBotDailyTokenUsageForOwner.mockResolvedValue(new Map([
      ["bot_pi", [{
        botId: "bot_pi",
        day: today,
        metrics: {
          input: 8,
          output: 3,
          cache: null,
        },
        breakdowns: [{
          backendId: "pi",
          model: "claude-sonnet-4-6",
          metrics: { input: 8, output: 3, cache: null },
        }],
      }]],
    ]))

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as {
      usageByBotId: Record<string, { capability: string; days: Array<{ day: string; period: string; metrics: unknown }> }>
    }
    const supported = body.usageByBotId.bot_pi!
    expect(supported.capability).toBe("supported")
    expect(supported.days).toHaveLength(30)
    expect(supported.days.at(-1)).toEqual({
      day: today,
      period: "in_progress",
      metrics: {
        input: 8,
        output: 3,
        cache: null,
      },
      breakdowns: [{
        backendId: "pi",
        model: "claude-sonnet-4-6",
        metrics: { input: 8, output: 3, cache: null },
      }],
    })
    expect(supported.days.slice(0, -1).every((day) => day.period === "closed")).toBe(true)
    expect(Object.fromEntries(Object.entries(body.usageByBotId).map(([id, usage]) => [id, usage.capability]))).toEqual({
      bot_claude: "supported",
      bot_codex: "supported",
      bot_cursor: "unsupported",
      bot_antigravity: "unknown",
      bot_agy: "supported",
      bot_grok: "supported",
      bot_opencode: "supported",
      bot_pi: "supported",
      bot_unknown: "unknown",
    })
    expect(mockGetBotDailyTokenUsageForOwner).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    )
  })

  it("uses the machine timezone for the 30-day token window", () => {
    const now = new Date("2026-08-29T16:00:01Z")
    const shanghaiDays = tokenUsageDayWindow(now, "Asia/Shanghai")
    expect(shanghaiDays).toHaveLength(30)
    expect(shanghaiDays.at(0)).toBe("2026-08-01")
    expect(shanghaiDays.at(-1)).toBe("2026-08-30")
    expect(tokenUsageDayWindow(now, "America/Los_Angeles").at(-1)).toBe("2026-08-29")
    expect(tokenUsageDayWindow(now, "not/a-time-zone").at(-1)).toBe("2026-08-29")
  })

  it("projects the GET usage response from the joined machine timezone", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-29T16:00:01Z"))
    try {
      mockListBotsForOwner.mockResolvedValue([{
        ...catalogBot("bot_1", "codex-cli"),
        tokenUsageTimeZone: "Asia/Shanghai",
      }])
      mockGetBotDailyTokenUsageForOwner.mockResolvedValue(new Map())

      const res = await GET(getReq(), ctx)
      const body = await res.json() as {
        usageByBotId: Record<string, { days: Array<{ day: string }> }>
      }
      expect(body.usageByBotId.bot_1?.days.at(-1)?.day).toBe("2026-08-30")
    } finally {
      vi.useRealTimers()
    }
  })
})
