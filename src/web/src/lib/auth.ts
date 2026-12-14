import { betterAuth } from "better-auth"
import { emailOTP, lastLoginMethod, oneTimeToken } from "better-auth/plugins"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  createAuth as createSharedAuth,
  getAuth as getSharedAuth,
  getAuthOtpRateLimitPolicy as getSharedAuthOtpRateLimitPolicy,
  sendOtpEmail as sendSharedOtpEmail,
  type ApiAuthRuntimeDeps,
  type ApiBetterAuthEnv,
} from "@alook/api/services"
import { generateAppleClientSecret } from "@/lib/apple-auth"
import { getPrimaryDb } from "@/lib/db"
import { checkRateLimit } from "@/lib/rate-limit"
import { getOtpSubject, renderOtpEmail, type OtpType } from "@alook/shared/email-templates"
import { syncResendSignupContact } from "./resend-contacts"

function createWebAuthDeps(): ApiAuthRuntimeDeps {
  return {
    betterAuth,
    emailOTP,
    lastLoginMethod,
    oneTimeToken,
    getPrimaryDb,
    checkRateLimit: checkRateLimit as ApiAuthRuntimeDeps["checkRateLimit"],
    syncResendSignupContact: syncResendSignupContact as ApiAuthRuntimeDeps["syncResendSignupContact"],
    generateAppleClientSecret,
    getOtpSubject,
    renderOtpEmail,
    waitUntilFallback: () => {
      const { ctx } = getCloudflareContext()
      return (promise) => ctx.waitUntil(promise)
    },
  }
}

export function getAuthOtpRateLimitPolicy(env: Env): { max: number; windowMs: number } {
  return getSharedAuthOtpRateLimitPolicy(env as unknown as ApiBetterAuthEnv)
}

export async function sendOtpEmail(
  env: Env,
  input: { email: string; otp: string; type: OtpType },
): Promise<void> {
  return sendSharedOtpEmail(env as unknown as ApiBetterAuthEnv, input, createWebAuthDeps())
}

export function createAuth(env: Env) {
  return createSharedAuth(env as unknown as ApiBetterAuthEnv, createWebAuthDeps())
}

export function getAuth(env: Env) {
  return getSharedAuth(env as unknown as ApiBetterAuthEnv, createWebAuthDeps())
}
