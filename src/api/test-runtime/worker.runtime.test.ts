/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { queries } from "@alook/shared"
import { getDb, getPrimaryDb } from "../src/services/db"

const runtimeEnv = env as unknown as { DB: D1Database }
const worker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
  }
}).default

describe("alook-api workerd runtime", () => {
  it("loads production D1 migrations and serves GET /api/health", async () => {
    const schema = await runtimeEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).bind("community_message").first<{ name: string }>()
    expect(schema?.name).toBe("community_message")

    const response = await worker.fetch(new Request("https://alook.ai/api/health"))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "ok" })
    expect(response.headers.get("X-Request-ID")).toBeTruthy()
  })

  it("reads and writes through D1 primary and unconstrained sessions in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const created = await queries.user.createUser(primaryDb, {
      name: "ApiRuntimeUser",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const readDb = getDb(runtimeEnv.DB)
    const found = await queries.user.getUsersByIds(readDb, [created.id])
    expect(found.map((row) => row.id)).toEqual([created.id])
  })

  it("enforces alook.page host isolation and rejects unmigrated routes in workerd", async () => {
    const blocked = await worker.fetch(new Request("https://alook.page/api/health"))
    expect(blocked.status).toBe(404)
    expect(blocked.headers.get("Cache-Control")).toBe("no-store")
  })
})
