import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { RUNTIME_LATEST_VERSIONS_KV_KEY } from "@alook/shared"

const kvStore = new Map<string, string>()

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: {
          CACHE_KV: {
            get: async (key: string) => kvStore.get(key) ?? null,
            put: async (key: string, val: string) => {
              kvStore.set(key, val)
            },
          },
        },
        userId: "owner_1",
        email: "owner@example.com",
      },
    }),
  },
}))

import { GET } from "./route"

describe("GET /api/community/runtimes/latest-versions", () => {
  beforeEach(() => {
    kvStore.clear()
  })

  it("returns cached versions and fails closed with 403 for cmk_/crk_ bearers", async () => {
    kvStore.set(
      RUNTIME_LATEST_VERSIONS_KV_KEY,
      JSON.stringify({
        versions: { claude: "2.1.40", agy: null },
        fetchedAt: "2026-12-14T10:00:00.000Z",
        expiresAt: Date.now() + 60_000,
      }),
    )

    const ok = await GET(new NextRequest("http://localhost/api/community/runtimes/latest-versions"), {} as any)
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { versions: Record<string, string | null>; fetchedAt: string }
    expect(body.versions.claude).toBe("2.1.40")
    expect(body.versions.agy).toBeNull()

    for (const bearer of ["Bearer cmk_test", "bearer cmk_test", "BEARER crk_test", "Bearer\tcrk_test"]) {
      const res = await GET(
        new NextRequest("http://localhost/api/community/runtimes/latest-versions", {
          headers: { Authorization: bearer },
        }),
        {} as any,
      )
      expect(res.status).toBe(403)
    }
  })
})
