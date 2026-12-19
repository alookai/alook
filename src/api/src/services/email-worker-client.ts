import { DEV_EMAIL_WORKER_URL, resolveMode } from "@alook/shared"
import type { ApiFetcherLike } from "./ws-do-client"

export interface ApiEmailWorkerEnv {
  EMAIL_WORKER?: ApiFetcherLike
  DEV_EMAIL_WORKER_URL?: string
  ALOOK_INTERNAL_TOKEN?: string
  NODE_ENV?: string
}

export async function sendEmailWorkerOtp(
  env: ApiEmailWorkerEnv,
  payload: { to: string; subject: string; html: string },
): Promise<Response> {
  const internalToken = env.ALOOK_INTERNAL_TOKEN?.trim()
  const fetchOptions: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
    },
    body: JSON.stringify(payload),
  }
  const isDev = resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV }) !== "production"
  const devUrl = env.DEV_EMAIL_WORKER_URL || DEV_EMAIL_WORKER_URL
  if (env.EMAIL_WORKER) {
    try {
      return await env.EMAIL_WORKER.fetch("http://internal/send/otp", fetchOptions)
    } catch (error) {
      if (!isDev) throw error
      return await fetch(`${devUrl}/send/otp`, fetchOptions)
    }
  }
  if (isDev) {
    return await fetch(`${devUrl}/send/otp`, fetchOptions)
  }
  throw new Error("EMAIL_WORKER binding is unavailable")
}
