import { isMobile, isTauri, tauriInvoke } from "@alook/shared/mode"
import { OwnerDeviceCertSchema, type OwnerDeviceCert } from "@alook/shared/owner-auth"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { isOutdatedNativeError } from "@/lib/community/native-error"

export interface MobileNativeOwnerDeviceSummary {
  deviceId: string
  deviceKeyId: string
  devicePubKey: string
  deviceLabel: string
  ownerUserId: string
  ownerHandle?: string
  ownerRootPubKey?: string
  cert?: OwnerDeviceCert
  minRevocationRev: number
}
let mobileNativeUnavailable = false
export const isMobileNativeOwnerAuthAvailable = (): boolean => isTauri() && isMobile() && !mobileNativeUnavailable

function parseNativeRecord(raw: unknown): MobileNativeOwnerDeviceSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const s = (k: string) => (typeof r[k] === "string" && r[k] ? (r[k] as string) : undefined)
  if (!s("deviceId") || !s("deviceKeyId") || !s("devicePubKey") || !s("deviceLabel") || !s("ownerUserId")) return null
  let cert: OwnerDeviceCert | undefined
  try {
    const p = s("certJson") ? OwnerDeviceCertSchema.safeParse(JSON.parse(s("certJson")!)) : null
    if (p?.success) cert = p.data
  } catch {}
  const rev = typeof r.minRevocationRev === "number" && Number.isSafeInteger(r.minRevocationRev)
    ? Math.max(0, r.minRevocationRev) : 0
  return {
    deviceId: s("deviceId")!, deviceKeyId: s("deviceKeyId")!, devicePubKey: s("devicePubKey")!,
    deviceLabel: s("deviceLabel")!, ownerUserId: s("ownerUserId")!, minRevocationRev: rev,
    ...(s("ownerHandle") ? { ownerHandle: s("ownerHandle") } : {}),
    ...(s("ownerRootPubKey") ? { ownerRootPubKey: s("ownerRootPubKey") } : {}), ...(cert ? { cert } : {}),
  }
}

async function callNative<T>(request: Record<string, unknown>, op: string): Promise<{ value: T } | null> {
  if (!isMobileNativeOwnerAuthAvailable()) return null
  try { return { value: await tauriInvoke<T>("mobile_owner_auth", { request }) } }
  catch (err) {
    if (isOutdatedNativeError(err)) mobileNativeUnavailable = true
    else trackAnalyticsEvent({
      kind: "operation", name: "owner_auth.mobile_native_keystore",
      target: op, outcome: "error", errorCode: "keystore_failed",
    })
    return null
  }
}

export const loadOrCreateMobileNativeDevice = async (input: {
  ownerUserId: string
  deviceLabel?: string
  ownerHandle?: string
  create: boolean
}) => parseNativeRecord((await callNative({ action: "load", ...input }, input.create ? "create" : "load"))?.value)

export const saveMobileNativeDeviceCert = async (input: {
  ownerUserId: string
  ownerRootPubKey: string
  cert: OwnerDeviceCert
  minRevocationRev: number
  deviceLabel?: string
  ownerHandle?: string
}) => Boolean(await callNative({ action: "saveCert", ...input }, "save_cert"))
export async function signWithMobileNativeDevice(ownerUserId: string, signingInput: string): Promise<string | null> {
  const res = await callNative<{ signature?: unknown }>({ action: "sign", ownerUserId, signingInput }, "sign")
  const sig = typeof res?.value?.signature === "string" ? res.value.signature : null
  if (sig) trackAnalyticsEvent({
    kind: "operation", name: "owner_auth.mobile_native_keystore", target: "sign", outcome: "ok",
  })
  return sig
}
export const clearMobileNativeDevice = async (ownerUserId?: string, certOnly = false): Promise<void> => {
  await callNative({ action: "clear", ...(ownerUserId ? { ownerUserId } : {}), certOnly }, "clear")
}
export const resetMobileNativeStoreForTest = (): void => { mobileNativeUnavailable = false }
