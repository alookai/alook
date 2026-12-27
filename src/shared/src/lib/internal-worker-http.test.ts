import { describe, expect, it } from "vitest"
import {
  WS_UPGRADE_AUTH_PROOF_HEADER,
  WS_UPGRADE_SESSION_HEADER,
  guardInternalWorkerHttpRequest,
  isJsonContentType,
  signWsUpgradeAuthProof,
  verifyWsUpgradeAuthProof,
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

describe("WS upgrade auth proof", () => {
  const input = { userId: "user_1", sessionToken: "sess_tok_abc", communityContract: "17" }

  it("signs and verifies a bound proof and rejects tampered fields, wrong secret, or empty inputs", async () => {
    expect(WS_UPGRADE_SESSION_HEADER).toBe("X-Alook-Ws-Session-Token")
    expect(WS_UPGRADE_AUTH_PROOF_HEADER).toBe("X-Alook-Ws-Auth-Proof")

    const proof = await signWsUpgradeAuthProof(input, "internal-secret")
    expect(proof).toBeTruthy()
    expect(await verifyWsUpgradeAuthProof(proof, input, "internal-secret")).toBe(true)

    expect(await verifyWsUpgradeAuthProof(proof, { ...input, userId: "user_2" }, "internal-secret")).toBe(false)
    expect(
      await verifyWsUpgradeAuthProof(proof, { ...input, sessionToken: "other_tok" }, "internal-secret"),
    ).toBe(false)
    expect(await verifyWsUpgradeAuthProof(proof, { ...input, communityContract: "18" }, "internal-secret")).toBe(false)
    expect(await verifyWsUpgradeAuthProof(proof, input, "wrong-secret")).toBe(false)
    expect(await verifyWsUpgradeAuthProof("not-a-valid-proof", input, "internal-secret")).toBe(false)
    expect(await verifyWsUpgradeAuthProof(null, input, "internal-secret")).toBe(false)
    expect(await verifyWsUpgradeAuthProof(proof, input, "")).toBe(false)
    expect(await verifyWsUpgradeAuthProof(proof, input, undefined)).toBe(false)

    expect(await signWsUpgradeAuthProof(input, "")).toBeNull()
    expect(await signWsUpgradeAuthProof(input, undefined)).toBeNull()
    expect(await signWsUpgradeAuthProof({ ...input, userId: "" }, "internal-secret")).toBeNull()
    expect(await signWsUpgradeAuthProof({ ...input, userId: "u\u00001" }, "internal-secret")).toBeNull()
  })
})
