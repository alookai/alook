import type { QrAuthDeviceCertBundle, QrAuthDeviceCertRequest } from "@alook/shared"
import { isDesktop, isMobile, isTauri } from "@alook/shared/mode"
import {
  OWNER_ED25519_PUBKEY_RE,
  OWNER_QR_SECRET_RE,
  computeQrCertReqMac,
  computeQrCertRespMac,
  verifyQrCertMac,
} from "@alook/shared/owner-auth"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import {
  discardPendingDeviceIdentity,
  installPendingDeviceCert,
  preparePendingDeviceIdentity,
  randomBase64Url,
} from "./device-auth"
import { getDesktopRole } from "./egress-stub"
import {
  commitQrDeviceOnDesktop,
  discardQrDeviceOnDesktop,
  getDesktopOwnerState,
  isDesktopOwnerAuthAvailable,
  parseDeviceUa,
  stageQrDeviceOnDesktop,
  syncDesktopInventoryToCloud,
} from "./owner-signer"

const QR_CERT_SURFACE = "mobile_handoff" as const

const trackQrCert = (
  name: "owner_auth.qr_cert_issue" | "owner_auth.qr_cert_persist",
  startedAt: number,
  outcome: "ok" | "error" | "cancelled",
  errorCode?: string,
) =>
  trackAnalyticsEvent({
    kind: "operation",
    name,
    surface: QR_CERT_SURFACE,
    outcome,
    ...(errorCode ? { errorCode } : {}),
    durationMs: Date.now() - startedAt,
  })

/**
 * Two-stage rollout gate protecting live v27.1.101 iOS/Android binaries (which reject `#t=...&s=...`).
 * Defaults to `false` until v27.1.102+ mobile binaries with multi-param fragment parsing are deployed.
 */
export function isMobileHandoffQrCertEmitEnabled(): boolean {
  return process.env.NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF === "1"
}

export function detectQrDeviceLabel(): string {
  const { browser, os, desktopOs } = parseDeviceUa()
  if (isTauri() && isDesktop()) return desktopOs ? `Alook Desktop (${desktopOs})` : "Alook Desktop"
  if (isMobile()) return os ? `Alook (${os})` : "Alook Mobile"
  const labelBrowser = browser === "Alook" ? "Browser" : browser
  return os ? `${labelBrowser} on ${os}` : labelBrowser
}

async function isPrimaryDesktopApprover(): Promise<boolean> {
  if (!isDesktopOwnerAuthAvailable()) return false
  const state = await getDesktopOwnerState().catch(() => null)
  return Boolean(state && state.isPrimary === true && getDesktopRole(state.ownerUserId) !== "secondary_desktop")
}

/** Generates a local-only 256-bit QR secret on Primary Main Computer Desktop (never sent to API). */
export async function createPrimaryDesktopQrSecret(): Promise<string | null> {
  return (await isPrimaryDesktopApprover()) ? randomBase64Url(32) : null
}

export async function prepareForwardQrClaimCert(
  qrToken: string,
  qrSecret: string | undefined,
): Promise<(QrAuthDeviceCertRequest & { deviceKeyId: string }) | null> {
  if (!qrSecret || !OWNER_QR_SECRET_RE.test(qrSecret)) return null
  try {
    const prepared = await preparePendingDeviceIdentity(detectQrDeviceLabel())
    if (!prepared) return null
    const reqMac = await computeQrCertReqMac(qrSecret, {
      qrToken,
      devicePubKey: prepared.devicePubKey,
      deviceLabel: prepared.deviceLabel,
    })
    return { ...prepared, reqMac }
  } catch {
    return null
  }
}

export const discardPendingQrDeviceKey = (deviceKeyId: string | undefined): Promise<void> =>
  discardPendingDeviceIdentity(deviceKeyId)

async function syncDesktopInventoryAfterQrChange(): Promise<void> {
  try {
    const { webInternalTransport } = await import("@/lib/alook-sdk")
    const server = await webInternalTransport
      .getOwnerSecurityInventory<{ inventory?: { primaryDeviceLabel?: string } }>()
      .catch(() => null)
    const existingLabel = server?.inventory?.primaryDeviceLabel?.trim()
    const { desktopOs } = parseDeviceUa()
    const fallbackLabel = desktopOs === "Windows" ? "Windows PC" : (desktopOs ?? "Main computer")
    await syncDesktopInventoryToCloud(existingLabel || fallbackLabel)
  } catch {
    // Best-effort cloud inventory sync; CRL refresh reconciles later.
  }
}

async function discardAndSyncQrDevice(stageId: string): Promise<void> {
  try {
    const discarded = await discardQrDeviceOnDesktop(stageId)
    if (discarded) await syncDesktopInventoryAfterQrChange()
  } catch {
    // Best-effort revocation + CRL sync; local devices store remains authoritative.
  }
}

/**
 * Stage -> decision -> commit/discard orchestrator for Forward Mobile Handoff QR approval.
 * Verifies out-of-band `reqMac` before calling Rust, attaches `respMac`, and relies on Rust
 * persisting the trusted device before signing and revoking + syncing CRL on discard.
 */
export async function approveWithQrDeviceCert<
  T extends { ok: boolean; approved: boolean; status?: number; code?: string },
>(input: {
  qrToken?: string
  qrSecret?: string
  devicePubKey?: string
  deviceLabel?: string
  reqMac?: string
  sendDecision: (bundle?: QrAuthDeviceCertBundle) => Promise<T>
  isAborted: () => boolean
}): Promise<T | null> {
  const { qrToken, qrSecret, devicePubKey, deviceLabel, reqMac, sendDecision, isAborted } = input
  const canAttempt = Boolean(
    qrToken
    && qrSecret
    && OWNER_QR_SECRET_RE.test(qrSecret)
    && devicePubKey
    && OWNER_ED25519_PUBKEY_RE.test(devicePubKey)
    && deviceLabel?.trim(),
  )
  let stageId: string | null = null
  let bundle: QrAuthDeviceCertBundle | undefined
  const startedAt = Date.now()
  if (canAttempt && (await isPrimaryDesktopApprover())) {
    try {
      const expectedReqMac = await computeQrCertReqMac(qrSecret!, {
        qrToken: qrToken!,
        devicePubKey: devicePubKey!,
        deviceLabel: deviceLabel!,
      })
      if (!reqMac || !verifyQrCertMac(expectedReqMac, reqMac)) {
        throw new Error("req_mac_invalid")
      }
      const staged = await stageQrDeviceOnDesktop({
        devicePubKey: devicePubKey!,
        deviceLabel: deviceLabel!,
      })
      if (staged?.status === "cancelled") {
        trackQrCert("owner_auth.qr_cert_issue", startedAt, "cancelled")
      } else if (staged?.status === "staged") {
        stageId = staged.stageId
        const respMac = await computeQrCertRespMac(qrSecret!, {
          qrToken: qrToken!,
          ownerRootPubKey: staged.ownerRootPubKey,
          ownerUserId: staged.cert.ownerUserId,
          devicePubKey: devicePubKey!,
          minRevocationRev: staged.minRevocationRev ?? 0,
        })
        bundle = {
          cert: staged.cert,
          ownerRootPubKey: staged.ownerRootPubKey,
          minRevocationRev: staged.minRevocationRev,
          respMac,
        }
      }
    } catch (error) {
      if (stageId) {
        void discardAndSyncQrDevice(stageId)
        stageId = null
      }
      const code = error instanceof Error && /^[a-z][a-z0-9_]{0,39}$/.test(error.message)
        ? error.message
        : "desktop_issue_failed"
      trackQrCert("owner_auth.qr_cert_issue", startedAt, "error", code)
      bundle = undefined
    }
  }

  if (isAborted()) {
    if (stageId) void discardAndSyncQrDevice(stageId)
    return null
  }
  try {
    let result = await sendDecision(bundle)
    if (bundle && !result.ok && result.status === 400 && result.code === "temporarily_unavailable") {
      if (stageId) {
        void discardAndSyncQrDevice(stageId)
        stageId = null
      }
      trackQrCert("owner_auth.qr_cert_issue", startedAt, "error", "api_schema_fallback")
      if (isAborted()) return null
      result = await sendDecision(undefined)
    }
    if (stageId) {
      if (result.ok && result.approved) {
        try {
          const committed = await commitQrDeviceOnDesktop(stageId)
          if (!committed) {
            trackQrCert("owner_auth.qr_cert_issue", startedAt, "error", "desktop_commit_failed")
          } else {
            trackQrCert("owner_auth.qr_cert_issue", startedAt, "ok")
            void syncDesktopInventoryAfterQrChange()
          }
        } catch {
          trackQrCert("owner_auth.qr_cert_issue", startedAt, "error", "desktop_commit_failed")
        }
      } else {
        void discardAndSyncQrDevice(stageId)
      }
    }
    return result
  } catch (error) {
    if (stageId) void discardAndSyncQrDevice(stageId)
    throw error
  }
}

export async function persistQrDeviceCertBundle(input: {
  bundle: QrAuthDeviceCertBundle | undefined
  sessionUserId: string | undefined
  qrSecret: string | undefined
  qrToken: string | undefined
  deviceKeyId: string | undefined
  devicePubKey: string | undefined
}): Promise<boolean> {
  const { bundle, sessionUserId, qrSecret, qrToken, deviceKeyId, devicePubKey } = input
  if (!bundle || !sessionUserId || !qrSecret || !qrToken || !deviceKeyId || !devicePubKey) {
    await discardPendingDeviceIdentity(deviceKeyId)
    return false
  }
  const startedAt = Date.now()
  try {
    const res = await installPendingDeviceCert({
      cert: bundle.cert,
      ownerRootPubKey: bundle.ownerRootPubKey,
      respMac: bundle.respMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: sessionUserId,
      expectedDeviceKeyId: deviceKeyId,
      expectedDevicePubKey: devicePubKey,
      minRevocationRev: bundle.minRevocationRev,
    })
    trackQrCert(
      "owner_auth.qr_cert_persist",
      startedAt,
      res.ok ? "ok" : "error",
      res.ok ? undefined : res.errorCode,
    )
    if (!res.ok) await discardPendingDeviceIdentity(deviceKeyId)
    return res.ok
  } catch {
    await discardPendingDeviceIdentity(deviceKeyId)
    trackQrCert("owner_auth.qr_cert_persist", startedAt, "error", "persist_failed")
    return false
  }
}
