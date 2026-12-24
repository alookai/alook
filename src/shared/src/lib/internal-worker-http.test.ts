import { describe, expect, it } from "vitest"
import { guardInternalWorkerHttpRequest, isJsonContentType } from "./internal-worker-http"

describe("isJsonContentType", () => {
  it("accepts application/json with optional parameters and rejects non-JSON media types", () => {
    expect(isJsonContentType("application/json")).toBe(true)
    expect(isJsonContentType("APPLICATION/JSON; charset=utf-8")).toBe(true)
    expect(isJsonContentType("text/plain")).toBe(false)
    expect(isJsonContentType("application/x-www-form-urlencoded")).toBe(false)
    expect(isJsonContentType("")).toBe(false)
    expect(isJsonContentType(null)).toBe(false)
  })
})

describe("guardInternalWorkerHttpRequest", () => {
  it("rejects any request carrying an Origin header with 403 even with valid token and JSON", async () => {
    const res = await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Authorization: "Bearer secret-token",
        "Content-Type": "application/json",
      },
      body: "{}",
    }), { internalToken: "secret-token", requireJson: true })
    expect(res?.status).toBe(403)
  })

  it.each([
    ["missing Authorization", undefined],
    ["wrong Bearer token", "Bearer wrong-token"],
    ["empty Bearer token", "Bearer   "],
    ["non-Bearer scheme", "Basic dXNlcjpwYXNz"],
  ])("returns 401 when internalToken is configured and header is %s", async (_label, authHeader) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (authHeader) headers.Authorization = authHeader
    const res = await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
      method: "POST",
      headers,
      body: "{}",
    }), { internalToken: "secret-token", requireJson: true })
    expect(res?.status).toBe(401)
  })

  it("allows matching Bearer token, skips check only when unset without requireToken, and fails closed on blank or required missing tokens", async () => {
    expect(await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
      method: "POST",
      headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
      body: "{}",
    }), { internalToken: "secret-token", requireJson: true })).toBeNull()

    expect(await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }), { internalToken: undefined, requireJson: true })).toBeNull()

    for (const internalToken of ["", "   "]) {
      const res = await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
        method: "POST",
        headers: { Authorization: "Bearer any-token", "Content-Type": "application/json" },
        body: "{}",
      }), { internalToken, requireJson: true })
      expect(res?.status).toBe(401)
    }

    for (const internalToken of [undefined, "", "   "]) {
      const res = await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
        method: "POST",
        headers: { Authorization: "Bearer any-token", "Content-Type": "application/json" },
        body: "{}",
      }), { internalToken, requireJson: true, requireToken: true })
      expect(res?.status).toBe(401)
    }
  })

  it("returns 415 when requireJson is true and Content-Type is missing or non-JSON", async () => {
    for (const contentType of [undefined, "text/plain", "multipart/form-data"]) {
      const headers: Record<string, string> = { Authorization: "Bearer secret-token" }
      if (contentType) headers["Content-Type"] = contentType
      const res = await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
        method: "POST",
        headers,
      }), { internalToken: "secret-token", requireJson: true })
      expect(res?.status).toBe(415)
    }

    expect(await guardInternalWorkerHttpRequest(new Request("http://internal/rpc", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "raw",
    }), { requireJson: false })).toBeNull()
  })
})
