import { recordWorkerAnalyticsEvent } from "@alook/shared/analytics"
import {
  guardInternalWorkerHttpRequest,
  isJsonContentType,
  readBoundedJsonRequest,
  toAlookAddress,
} from "@alook/shared"
import emailWorkerPkg from "../package.json"

const MAX_OTP_BODY_BYTES = 64 * 1024
const EMAIL_ANALYTICS_DEFAULTS = {
  clientType: "api" as const,
  platform: "server" as const,
  appVersion: emailWorkerPkg.version,
}

export { ImapPollerDO } from "./imap-poller-do"

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" })
    }
    const isSendOtp = url.pathname === "/send/otp"
    const blocked = await guardInternalWorkerHttpRequest(request, {
      internalToken: env.ALOOK_INTERNAL_TOKEN,
    })
    if (blocked) return blocked
    if (request.method !== "POST") {
      return Response.json({ error: "method not allowed" }, { status: 405 })
    }
    if (!isSendOtp) {
      return Response.json({ error: "not found" }, { status: 404 })
    }
    if (!isJsonContentType(request.headers.get("Content-Type"))) {
      return new Response("Unsupported Media Type", { status: 415 })
    }
    return this.handleSendOtp(request, env)
  },

  async handleSendOtp(request: Request, env: Env): Promise<Response> {
    const parsed = await readBoundedJsonRequest(request, MAX_OTP_BODY_BYTES)
    if (!parsed.ok) {
      return parsed.reason === "oversized"
        ? Response.json({ error: "payload too large" }, { status: 413 })
        : Response.json({ error: "invalid json body" }, { status: 400 })
    }
    const raw = parsed.value
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return Response.json({ error: "invalid json body" }, { status: 400 })
    }
    const body = raw as Record<string, unknown>
    const to = typeof body.to === "string" ? body.to.trim() : ""
    const subject = typeof body.subject === "string" ? body.subject.trim() : ""
    if (!to || !subject) {
      return Response.json({ error: "to and subject are required" }, { status: 400 })
    }
    if (body.html !== undefined && typeof body.html !== "string") {
      return Response.json({ error: "html must be a string" }, { status: 400 })
    }
    const startedAt = Date.now()
    try {
      await env.SEND_EMAIL.send({
        from: toAlookAddress("no-reply"),
        to,
        subject,
        html: body.html ?? "",
      })
      recordWorkerAnalyticsEvent(
        env.ANALYTICS,
        {
          kind: "operation",
          name: "email.send_otp",
          surface: "otp",
          outcome: "ok",
          durationMs: Date.now() - startedAt,
        },
        EMAIL_ANALYTICS_DEFAULTS,
      )
      return Response.json({ ok: true })
    } catch (error) {
      recordWorkerAnalyticsEvent(
        env.ANALYTICS,
        {
          kind: "operation",
          name: "email.send_otp",
          surface: "otp",
          outcome: "error",
          errorCode: "provider_error",
          durationMs: Date.now() - startedAt,
        },
        EMAIL_ANALYTICS_DEFAULTS,
      )
      throw error
    }
  },

  email(message: ForwardableEmailMessage): void {
    message.setReject("Agent email has been retired")
  },
}
