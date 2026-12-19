import { describe, it, expect, vi } from "vitest"
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))
import handler from "./index"

describe("POST /send/otp", () => {
  function makeOtpRequest(body: Record<string, unknown>) {
    return new Request("http://localhost/send/otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  }

  function otpEnv() {
    const send = vi.fn().mockResolvedValue({ messageId: "mock-msg-id" })
    const sendEmail = { send } as unknown as SendEmail
    return {
      env: { SEND_EMAIL: sendEmail },
      send,
    }
  }

  it("sends OTP email via SEND_EMAIL binding", async () => {
    const { env, send } = otpEnv()
    const res = await handler.fetch(
      makeOtpRequest({ to: "user@example.com", subject: "Your code", html: "<p>123456</p>" }),
      env,
    )

    expect(res.status).toBe(200)
    const json = await res.json() as { ok: boolean }
    expect(json.ok).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith({
      from: "no-reply@alook.ai",
      to: "user@example.com",
      subject: "Your code",
      html: "<p>123456</p>",
    })
  })

  it("returns 400 when 'to' is missing", async () => {
    const { env } = otpEnv()
    const res = await handler.fetch(
      makeOtpRequest({ subject: "code", html: "<p>x</p>" }),
      env,
    )
    expect(res.status).toBe(400)
  })

  it("returns 400 when 'subject' is missing", async () => {
    const { env } = otpEnv()
    const res = await handler.fetch(
      makeOtpRequest({ to: "user@example.com", html: "<p>x</p>" }),
      env,
    )
    expect(res.status).toBe(400)
  })

  it.each([
    ["malformed JSON", "{not-json"],
    ["null JSON", "null"],
    ["array JSON", "[]"],
    ["non-string to", JSON.stringify({ to: 123, subject: "Code" })],
    ["whitespace-only to", JSON.stringify({ to: "   ", subject: "Code" })],
    ["non-string subject", JSON.stringify({ to: "user@example.com", subject: ["Code"] })],
    ["whitespace-only subject", JSON.stringify({ to: "user@example.com", subject: "   " })],
    ["non-string html", JSON.stringify({ to: "user@example.com", subject: "Code", html: 123 })],
  ])("returns 400 without sending for %s", async (_name, rawBody) => {
    const { env, send } = otpEnv()
    const res = await handler.fetch(
      new Request("http://localhost/send/otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBody,
      }),
      env,
    )
    expect(res.status).toBe(400)
    expect(send).not.toHaveBeenCalled()
  })
})


it("propagates an OTP send failure instead of claiming success", async () => {
  const send = vi.fn().mockRejectedValue(new Error("mail unavailable"))
  await expect(handler.fetch(new Request("https://worker.test/send/otp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ to: "owner@example.test", subject: "Code" }),
  }), { SEND_EMAIL: { send } } as unknown as Parameters<typeof handler.fetch>[1])).rejects.toThrow("mail unavailable")
})

it.each(["/send/agent", "/imap/start?accountId=old", "/imap/sync?accountId=old"])("retired endpoint %s cannot invoke bindings", async (path) => {
  const env = new Proxy({}, { get() { throw new Error("retired binding accessed") } })
  const result = await handler.fetch(new Request(`https://worker.test${path}`, { method: "POST" }), env as Parameters<typeof handler.fetch>[1])
  expect(result.status).toBe(404)
})

it("rejects retired inbound agent mail without reading or archiving it", async () => {
  const setReject = vi.fn()
  handler.email({ setReject } as unknown as ForwardableEmailMessage)
  expect(setReject).toHaveBeenCalledWith("Agent email has been retired")
})

describe("internal HTTP control plane hardening", () => {
  it("rejects Origin with 403, text/plain with 415, and missing/wrong ALOOK_INTERNAL_TOKEN with 401 while keeping /health accessible", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "ok" })
    const env = {
      SEND_EMAIL: { send } as unknown as SendEmail,
      ALOOK_INTERNAL_TOKEN: "secret-internal-token",
    }

    const health = await handler.fetch(new Request("http://localhost/health"), env)
    expect(health.status).toBe(200)

    const crossOrigin = await handler.fetch(new Request("http://localhost/send/otp", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Authorization: "Bearer secret-internal-token",
      },
      body: JSON.stringify({ to: "u@example.com", subject: "Code" }),
    }), env)
    expect(crossOrigin.status).toBe(403)

    const wrongType = await handler.fetch(new Request("http://localhost/send/otp", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        Authorization: "Bearer secret-internal-token",
      },
      body: JSON.stringify({ to: "u@example.com", subject: "Code" }),
    }), env)
    expect(wrongType.status).toBe(415)

    for (const authHeader of [undefined, "Bearer wrong-token", "Basic abc"]) {
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (authHeader) headers.Authorization = authHeader
      const unauth = await handler.fetch(new Request("http://localhost/send/otp", {
        method: "POST",
        headers,
        body: JSON.stringify({ to: "u@example.com", subject: "Code" }),
      }), env)
      expect(unauth.status).toBe(401)
    }
    expect(send).not.toHaveBeenCalled()

    const authed = await handler.fetch(new Request("http://localhost/send/otp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-internal-token",
      },
      body: JSON.stringify({ to: "u@example.com", subject: "Code", html: "<p>123456</p>" }),
    }), env)
    expect(authed.status).toBe(200)
    expect(send).toHaveBeenCalledOnce()
  })
})
