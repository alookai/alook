import { describe, expect, it } from "vitest"
import {
  WS_UPGRADE_AUTH_HEADER,
  guardInternalWorkerHttpRequest,
  isJsonContentType,
  signWsUpgradeAuth,
  verifyWsUpgradeAuth,
} from "./internal-worker-http"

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

describe("WS upgrade auth header", () => {
  it("signs and verifies a bound <sessionToken>.<hmac> header and rejects tampered or empty inputs", async () => {
    expect(WS_UPGRADE_AUTH_HEADER).toBe("X-Alook-Ws-Upgrade-Auth")

    const header = await signWsUpgradeAuth("user_1", "17", "sess_tok_abc", "internal-secret")
    expect(header).toMatch(/^sess_tok_abc\.[A-Za-z0-9_-]{43}$/)
    expect(await verifyWsUpgradeAuth(header, "user_1", "17", "internal-secret")).toBe("sess_tok_abc")

    expect(await verifyWsUpgradeAuth(header, "user_2", "17", "internal-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth(header, "user_1", "18", "internal-secret")).toBeNull()
    const sig = header!.split(".")[1]
    expect(await verifyWsUpgradeAuth(`other_tok.${sig}`, "user_1", "17", "internal-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth(header, "user_1", "17", "wrong-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth("no-dot", "user_1", "17", "internal-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth(".onlysig", "user_1", "17", "internal-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth("tok.not-32-bytes", "user_1", "17", "internal-secret")).toBeNull()
    const zeroSig = "A".repeat(43)
    expect(await verifyWsUpgradeAuth(`tok\u0000x.${zeroSig}`, "user_1", "17", "internal-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth(null, "user_1", "17", "internal-secret")).toBeNull()
    expect(await verifyWsUpgradeAuth(header, "user_1", "17", "")).toBeNull()
    expect(await verifyWsUpgradeAuth(header, "user_1", "17", undefined)).toBeNull()

    expect(await signWsUpgradeAuth("user_1", "17", "sess_tok_abc", "")).toBeNull()
    expect(await signWsUpgradeAuth("user_1", "17", "sess_tok_abc", undefined)).toBeNull()
    expect(await signWsUpgradeAuth("", "17", "sess_tok_abc", "internal-secret")).toBeNull()
    expect(await signWsUpgradeAuth("u\u00001", "17", "sess_tok_abc", "internal-secret")).toBeNull()
  })
})
