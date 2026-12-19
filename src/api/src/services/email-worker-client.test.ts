import { afterEach, describe, expect, it, vi } from "vitest"
import { sendEmailWorkerOtp } from "./email-worker-client"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("sendEmailWorkerOtp", () => {
  it("rethrows EMAIL_WORKER binding failures in production without falling back to devUrl", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const bindingFetch = vi.fn().mockRejectedValue(new Error("binding down"))

    await expect(
      sendEmailWorkerOtp(
        {
          NODE_ENV: "production",
          ALOOK_INTERNAL_TOKEN: "prod-secret",
          DEV_EMAIL_WORKER_URL: "http://127.0.0.1:8788",
          EMAIL_WORKER: { fetch: bindingFetch },
        },
        { to: "u@example.com", subject: "Code", html: "<p>123456</p>" },
      ),
    ).rejects.toThrow("binding down")

    expect(bindingFetch).toHaveBeenCalledOnce()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("falls back to devUrl with Authorization Bearer token in development", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }))
    const bindingFetch = vi.fn().mockRejectedValue(new Error("local binding offline"))

    const res = await sendEmailWorkerOtp(
      {
        NODE_ENV: "development",
        ALOOK_INTERNAL_TOKEN: "dev-secret",
        DEV_EMAIL_WORKER_URL: "http://127.0.0.1:8788",
        EMAIL_WORKER: { fetch: bindingFetch },
      },
      { to: "u@example.com", subject: "Code", html: "<p>123456</p>" },
    )

    expect(res.status).toBe(200)
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:8788/send/otp",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer dev-secret",
        },
      }),
    )
  })
})
