import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { describe, expect, it } from "vitest"
import { useRouterSuite } from "./test-harness"

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("GET /health", () => {
    it("returns the exact health response", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/health"), suite.env as any)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: "ok" })
    })
  })

  describe("/internal/ready", () => {
    it("returns version metadata and schema version with no-store headers and zero DO wakeups", async () => {
      const envWithMeta = {
        ...suite.env,
        CF_VERSION_METADATA: {
          id: "ws-do-ver-123",
          tag: "",
          timestamp: "2026-12-22T00:00:00Z",
        },
      }
      const res = await suite.handler.fetch(new Request("http://localhost/internal/ready"), envWithMeta as any)

      expect(res.status).toBe(200)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      expect(await res.json()).toEqual({
        ok: true,
        service: "alook-ws-do",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        versionId: "ws-do-ver-123",
        versionTimestamp: "2026-12-22T00:00:00Z",
      })
      expect(suite.doMock.get).not.toHaveBeenCalled()
      expect(suite.rateLimitMock.get).not.toHaveBeenCalled()

      const headRes = await suite.handler.fetch(
        new Request("http://localhost/internal/ready", { method: "HEAD" }),
        envWithMeta as any,
      )
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get("Cache-Control")).toBe("no-store")
      expect(headRes.headers.get("Content-Type")).toContain("application/json")
      expect(await headRes.text()).toBe("")
    })

    it("falls back to null version fields when CF_VERSION_METADATA is absent", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/internal/ready"), suite.env as any)

      expect(res.status).toBe(200)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      expect(await res.json()).toEqual({
        ok: true,
        service: "alook-ws-do",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        versionId: null,
        versionTimestamp: null,
      })
    })

    it("rejects cross-origin requests with 403 and enforces ALOOK_INTERNAL_TOKEN with 401/200", async () => {
      const envWithToken = {
        ...suite.env,
        ALOOK_INTERNAL_TOKEN: "internal-secret-token",
      }

      const crossOrigin = await suite.handler.fetch(
        new Request("http://localhost/internal/ready", {
          headers: { Origin: "https://evil.example" },
        }),
        envWithToken as any,
      )
      expect(crossOrigin.status).toBe(403)

      const missingAuth = await suite.handler.fetch(
        new Request("http://localhost/internal/ready"),
        envWithToken as any,
      )
      expect(missingAuth.status).toBe(401)

      const wrongAuth = await suite.handler.fetch(
        new Request("http://localhost/internal/ready", {
          headers: { Authorization: "Bearer wrong-token" },
        }),
        envWithToken as any,
      )
      expect(wrongAuth.status).toBe(401)

      const validAuth = await suite.handler.fetch(
        new Request("http://localhost/internal/ready", {
          headers: { Authorization: "Bearer internal-secret-token" },
        }),
        envWithToken as any,
      )
      expect(validAuth.status).toBe(200)
      expect(validAuth.headers.get("Cache-Control")).toBe("no-store")
      expect(await validAuth.json()).toMatchObject({
        ok: true,
        service: "alook-ws-do",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
    })
  })
})
