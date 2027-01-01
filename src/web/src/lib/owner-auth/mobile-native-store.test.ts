import * as crypto from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  OWNER_AUTH_CERT_DOMAIN, OWNER_AUTH_MSG_DOMAIN, OWNER_AUTH_RENEW_DOMAIN,
  buildOwnerSigningInput, computeOwnerKeyId, type OwnerDeviceCert,
} from "@alook/shared/owner-auth"

const runtime = vi.hoisted(() => ({
  tauri: true,
  mobile: true,
  invoke: vi.fn(),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => runtime.tauri,
  isMobile: () => runtime.mobile,
  isDesktop: () => false,
  tauriInvoke: (...args: unknown[]) => runtime.invoke(...args),
}))

import {
  clearAllStoredDeviceAuth,
  clearStoredDeviceCert,
  getStoredDeviceAuth,
  handleOwnerDeviceWsFrame,
  maybeSilentRenewCert,
  requestDeviceApproval,
  resetDeviceAuthForTest,
  signEnvelopeWithDeviceCert,
} from "./device-auth"
import {
  isMobileNativeOwnerAuthAvailable,
  saveMobileNativeDeviceCert,
} from "./mobile-native-store"

function makeKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const rawPub = publicKey.export({ type: "spki", format: "der" }).subarray(-32)
  const pubKey = rawPub.toString("base64url")
  const keyId = crypto.createHash("sha256").update(rawPub).digest().subarray(0, 16).toString("base64url")
  const sign = (input: string) => crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url")
  return { pubKey, keyId, privateKey, rawPub, sign }
}

describe("mobile native Keychain/Keystore bridge (device-auth + mobile-native-store)", () => {
  beforeEach(() => {
    runtime.tauri = true
    runtime.mobile = true
    runtime.invoke.mockReset()
    resetDeviceAuthForTest()
  })

  it("loads cert from native keystore, signs message envelopes via native plugin, and clears cert", async () => {
    const root = makeKeypair()
    const dev = makeKeypair()
    const nowMs = Date.now()
    const certBody = {
      v: 1 as const,
      ownerUserId: "u_mobile",
      deviceKeyId: dev.keyId,
      devicePubKey: dev.pubKey,
      deviceLabel: "iPhone 16",
      allowedScopes: "all_delegatable" as const,
      issuedAt: nowMs - 1000,
      enrolledAt: nowMs - 1000,
      maxLifetimeExp: nowMs + 89 * 86_400_000,
      expiresAt: nowMs + 3 * 86_400_000,
      issuerKeyId: root.keyId,
    }
    const cert: OwnerDeviceCert = {
      ...certBody,
      issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, certBody)),
    }

    let storedCertJson: string | null = JSON.stringify(cert)
    runtime.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "mobile_owner_auth") throw new Error(`unexpected cmd: ${cmd}`)
      const req = (args?.request ?? {}) as Record<string, unknown>
      if (req.action === "load") {
        return {
          deviceId: "dev_native_1",
          deviceKeyId: dev.keyId,
          devicePubKey: dev.pubKey,
          deviceLabel: "iPhone 16",
          ownerUserId: "u_mobile",
          ownerRootPubKey: storedCertJson ? root.pubKey : undefined,
          certJson: storedCertJson ?? undefined,
          minRevocationRev: storedCertJson ? 4 : 0,
        }
      }
      if (req.action === "sign") {
        const input = String(req.signingInput ?? "")
        expect(
          input.startsWith(OWNER_AUTH_MSG_DOMAIN) || input.startsWith(OWNER_AUTH_RENEW_DOMAIN),
        ).toBe(true)
        return { signature: dev.sign(input) }
      }
      if (req.action === "clear") {
        storedCertJson = null
        return null
      }
      throw new Error(`unexpected action: ${String(req.action)}`)
    })

    expect(isMobileNativeOwnerAuthAvailable()).toBe(true)
    const summary = await getStoredDeviceAuth("u_mobile")
    expect(summary?.deviceKeyId).toBe(dev.keyId)
    expect(summary?.cert?.deviceKeyId).toBe(await computeOwnerKeyId(dev.rawPub))

    const env = await signEnvelopeWithDeviceCert({
      ownerUserId: "u_mobile",
      scope: "message:send",
      payload: { type: "message:send", conversationRef: "/.dm/gus#1813" },
      nowMs,
    })
    expect(env).not.toBeNull()
    expect(env?.keyId).toBe(dev.keyId)
    expect(env?.minRevocationRev).toBe(4)

    // Native silent renewal exercises writeStoredDeviceRecord native saveCert path.
    const renewFrames: unknown[] = []
    let savedNativeCert = false
    const origImpl = runtime.invoke.getMockImplementation()!
    runtime.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const req = (args?.request ?? {}) as Record<string, unknown>
      if (cmd === "mobile_owner_auth" && req.action === "saveCert") {
        savedNativeCert = true
        storedCertJson = JSON.stringify(req.cert)
        return { ok: true }
      }
      return origImpl(cmd, args)
    })
    const renewP = maybeSilentRenewCert((f) => renewFrames.push(f), {
      ownerUserId: "u_mobile",
      nowMs,
    })
    await vi.waitFor(() => expect(renewFrames).toHaveLength(1))
    const renewedBody = {
      ...certBody,
      issuedAt: nowMs - 500,
      expiresAt: nowMs + 13 * 86_400_000,
    }
    const renewedCert: OwnerDeviceCert = {
      ...renewedBody,
      issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, renewedBody)),
    }
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: String((renewFrames[0] as { requestId: string }).requestId),
      ownerRootPubKey: root.pubKey,
      cert: renewedCert,
      minRevocationRev: 5,
    })
    expect((await renewP).status).toBe("renewed")
    expect(savedNativeCert).toBe(true)

    // Native saveCert persistence failure rejects cleanly instead of silently updating cache.
    const failRenewFrames: unknown[] = []
    runtime.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const req = (args?.request ?? {}) as Record<string, unknown>
      if (cmd === "mobile_owner_auth" && req.action === "saveCert") {
        throw new Error("keychain locked")
      }
      return origImpl(cmd, args)
    })
    storedCertJson = JSON.stringify(cert)
    resetDeviceAuthForTest()
    const failRenewP = maybeSilentRenewCert((f) => failRenewFrames.push(f), {
      ownerUserId: "u_mobile",
      nowMs,
    })
    await vi.waitFor(() => expect(failRenewFrames).toHaveLength(1))
    const failReqId = String((failRenewFrames[0] as { requestId: string }).requestId)
    await expect(handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: failReqId,
      ownerRootPubKey: root.pubKey,
      cert: renewedCert,
      minRevocationRev: 5,
    })).rejects.toThrow(/Failed persisting mobile native device certificate/)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:reject",
      requestId: failReqId,
      reason: "denied",
    })
    await expect(failRenewP).rejects.toThrow(/denied/)

    // Native sign failure throws cleanly instead of silently returning an unsigned envelope.
    runtime.invoke.mockImplementationOnce(async () => ({ signature: null }))
    await expect(signEnvelopeWithDeviceCert({
      ownerUserId: "u_mobile",
      scope: "message:send",
      payload: { type: "message:send", conversationRef: "/.dm/gus#1813" },
      nowMs,
    })).rejects.toThrow(/Mobile native keystore signing failed/)

    runtime.invoke.mockImplementation(origImpl)
    await clearStoredDeviceCert("u_mobile")
    expect(storedCertJson).toBeNull()
    const afterClear = await signEnvelopeWithDeviceCert({
      ownerUserId: "u_mobile",
      scope: "message:send",
      payload: { type: "message:send", conversationRef: "/.dm/gus#1813" },
      nowMs,
    })
    expect(afterClear).toBeNull()
    // Native create + label update + saveCert failure + non-outdated error telemetry + global clear
    let created = false
    let curLabel = "Pixel 9"
    let failSave = false
    runtime.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "mobile_owner_auth") throw new Error(`unexpected cmd: ${cmd}`)
      const req = (args?.request ?? {}) as Record<string, unknown>
      if (req.action === "load") {
        if (!created && !req.create) return null
        created = true
        if (typeof req.deviceLabel === "string") curLabel = req.deviceLabel
        return {
          deviceId: "dev_native_2",
          deviceKeyId: dev.keyId,
          devicePubKey: dev.pubKey,
          deviceLabel: curLabel,
          ownerUserId: "u_mobile_2",
          minRevocationRev: 0,
        }
      }
      if (req.action === "saveCert") {
        if (failSave) throw new Error("keystore busy")
        return { ok: true }
      }
      if (req.action === "sign") {
        return { signature: dev.sign(String(req.signingInput ?? "")) }
      }
      if (req.action === "clear") {
        created = false
        return { ok: true }
      }
      throw new Error(`unexpected action: ${String(req.action)}`)
    })
    const sent: unknown[] = []
    const handle = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Pixel 9",
      ownerUserId: "u_mobile_2",
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    handle.cancel()
    await expect(handle.promise).rejects.toThrow(/cancelled/i)
    expect(created).toBe(true)

    // Label update on existing native identity reuses native key without recreating IDB.
    const sent2: unknown[] = []
    const handle2 = requestDeviceApproval((f) => sent2.push(f), {
      deviceLabel: "Pixel 9 Pro",
      ownerUserId: "u_mobile_2",
    })
    await vi.waitFor(() => expect(sent2).toHaveLength(1))
    expect(curLabel).toBe("Pixel 9 Pro")
    failSave = true
    await handleOwnerDeviceWsFrame({
      type: "owner_device:reject",
      requestId: handle2.requestId,
      reason: "denied",
    })
    await expect(handle2.promise).rejects.toThrow(/denied/i)

    // Non-outdated native error records telemetry without latching fallback; saveCert helper works.
    runtime.invoke.mockRejectedValueOnce(new Error("transient keystore error"))
    expect(await getStoredDeviceAuth("u_transient_err")).toBeNull()
    expect(isMobileNativeOwnerAuthAvailable()).toBe(true)

    failSave = false
    expect(await saveMobileNativeDeviceCert({
      ownerUserId: "u_mobile_2",
      ownerRootPubKey: root.pubKey,
      cert: { ...cert, ownerUserId: "u_mobile_2" },
      minRevocationRev: 2,
      deviceLabel: "Pixel 9 Pro",
    })).toBe(true)

    await clearAllStoredDeviceAuth()
    expect(created).toBe(false)
  })

  it("latches N-1 fallback gracefully when mobile native command is absent on older APK/IPA", async () => {
    runtime.invoke.mockRejectedValueOnce(new Error("Command mobile_owner_auth not found"))
    expect(isMobileNativeOwnerAuthAvailable()).toBe(true)
    expect(await getStoredDeviceAuth("u_old_apk")).toBeNull()
    expect(isMobileNativeOwnerAuthAvailable()).toBe(false)
  })
})
