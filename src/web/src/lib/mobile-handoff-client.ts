import type { QrAuthDeviceCertBundle, QrAuthDeviceCertRequest } from "@alook/shared"
import { isSafeRedirectPath } from "@alook/shared/safe-redirect"
import {
  buildCrossDeviceAppTrampolineUrl,
  consumeCrossDeviceQrFragment,
  createCrossDeviceQrPkce,
  formatSixDigitCode,
  listenNativeCrossDeviceQr,
  MOBILE_STORE_URLS,
  parseCrossDeviceQrFragment,
  parseCrossDeviceQrPayload,
  postQrAuthJson,
  takeNativeCrossDeviceQrToken,
  type QrAuthApiErrorCode,
  type QrAuthResult,
} from "./cross-device-qr-client"

const API_PREFIX = "/api/auth/mobile-handoff"

export {
  buildCrossDeviceAppTrampolineUrl as buildMobileAppTrampolineUrl,
  consumeCrossDeviceQrFragment as consumeMobileHandoffFragment,
  createCrossDeviceQrPkce as createMobileHandoffPkce,
  formatSixDigitCode,
  listenNativeCrossDeviceQr as listenNativeMobileHandoff,
  MOBILE_STORE_URLS,
  parseCrossDeviceQrFragment as parseMobileHandoffFragment,
  parseCrossDeviceQrPayload as parseMobileHandoffPayload,
  takeNativeCrossDeviceQrToken as takeNativeMobileHandoffToken,
}

export type MobileHandoffApiErrorCode = QrAuthApiErrorCode
export type MobileHandoffResult<T> = QrAuthResult<T>

export type MobileHandoffCreateResponse = {
  sessionId: string
  qrUrl: string
  code: string
  expiresAt: number
  ttlMs: number
}
export type MobileHandoffStatusResponse = {
  status:
    | "pending" | "scanned" | "approved" | "exchanging" | "consumed"
    | "rejected" | "cancelled" | "replaced" | "failed" | "expired"
  deviceHint?: string
  deviceCertRequest?: QrAuthDeviceCertRequest
  expiresAt: number
  confirmExpiresAt?: number
}
export type MobileHandoffClaimResponse = { claimId: string; status: "scanned"; expiresAt: number }
export type MobileHandoffDecisionResponse = { status: "approved"; expiresAt: number } | { status: "rejected" }
export type MobileHandoffExchangeResponse =
  | { status: "waiting_approval"; expiresAt: number }
  | { status: "authenticated"; redirectPath: string; userId?: string; deviceCertBundle?: QrAuthDeviceCertBundle }
  | { status: "expired" }
  | { status: "rejected" }

const postMobileHandoff = <T>(
  endpoint: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
) => postQrAuthJson<T>(`${API_PREFIX}/${endpoint}`, payload, { signal })

export const createMobileHandoff = (signal?: AbortSignal) =>
  postMobileHandoff<MobileHandoffCreateResponse>("create", undefined, signal)
export const getMobileHandoffStatus = (sessionId: string, signal?: AbortSignal) =>
  postMobileHandoff<MobileHandoffStatusResponse>("status", { sessionId }, signal)
export const claimMobileHandoff = (
  payload:
    | { qrToken: string; claimChallenge: string; devicePubKey?: string; deviceLabel?: string; reqMac?: string }
    | { code: string; claimChallenge: string },
  signal?: AbortSignal,
) => postMobileHandoff<MobileHandoffClaimResponse>("claim", payload, signal)
export const decideMobileHandoff = (
  sessionId: string,
  action: "approve" | "reject",
  signal?: AbortSignal,
  deviceCertBundle?: QrAuthDeviceCertBundle,
) => postMobileHandoff<MobileHandoffDecisionResponse>(
  "decision",
  action === "approve" && deviceCertBundle
    ? { sessionId, action, deviceCertBundle }
    : { sessionId, action },
  signal,
)
export async function exchangeMobileHandoff(
  claimId: string,
  claimVerifier: string,
  signal?: AbortSignal,
): Promise<MobileHandoffResult<MobileHandoffExchangeResponse>> {
  const res = await postMobileHandoff<MobileHandoffExchangeResponse>(
    "exchange",
    { claimId, claimVerifier },
    signal,
  )
  if (res.ok && res.data.status === "authenticated") {
    const redirectPath = isSafeRedirectPath(res.data.redirectPath) ? res.data.redirectPath : "/c/me"
    return {
      ok: true,
      data: {
        status: "authenticated",
        redirectPath,
        ...(res.data.userId ? { userId: res.data.userId } : {}),
        ...(res.data.deviceCertBundle ? { deviceCertBundle: res.data.deviceCertBundle } : {}),
      },
    }
  }
  return res
}
