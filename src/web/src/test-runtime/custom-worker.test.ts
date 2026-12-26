import handler from "../../custom-worker"
import { describe, expect, it, vi } from "vitest"

describe("custom Worker composition", () => {
  it("exports only fetch without scheduled or Durable Object classes", async () => {
    const assetsFetch = vi.fn(async () => new Response("<main>404</main>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }))
    const env = { ASSETS: { fetch: assetsFetch } } as unknown as CloudflareEnv

    const response = await handler.fetch!(
      new Request("https://alook.ai/nonexistent") as Request<unknown, IncomingRequestCfProperties>,
      env,
      {} as ExecutionContext,
    )

    expect(response.status).toBe(404)
    expect(await response.text()).toContain("404")
    expect("DOQueueHandler" in handler).toBe(false)
    expect((handler as ExportedHandler<CloudflareEnv>).scheduled).toBeUndefined()
  })
})
