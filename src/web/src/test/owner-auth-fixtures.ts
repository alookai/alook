import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  bytesToBase64Url,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerAuthEnvelope,
  type OwnerCertAllowedScopes,
  type OwnerDeviceCert,
  type OwnerRevocationList,
} from "@alook/shared/owner-auth"
import type { DesktopOwnerStateSnapshot } from "@/lib/owner-auth/owner-signer"

export type OwnerKeyFixture = {
  privateKey: CryptoKey
  pubKey: string
  keyId: string
  signRaw: (input: string) => Promise<string>
  signCtrl: (payload: Record<string, unknown>, scope: "owner:inventory", minRev?: number) => Promise<OwnerAuthEnvelope>
  signCrl: (rev: number, revokedKeyIds: string[]) => Promise<OwnerRevocationList>
  issueCert: (opts: {
    ownerUserId?: string
    devicePubKey: string
    deviceKeyId: string
    deviceLabel?: string
    allowedScopes?: OwnerCertAllowedScopes
    issuedAt?: number
    expiresAt?: number
    enrolledAt?: number
    maxLifetimeExp?: number
  }) => Promise<OwnerDeviceCert>
  makeDesktopState: (
    devices?: DesktopOwnerStateSnapshot["trustedDevices"],
    rev?: number,
    extra?: Partial<DesktopOwnerStateSnapshot>,
  ) => DesktopOwnerStateSnapshot
  makeSignedInventory: (
    primaryDeviceLabel: string,
    rev?: number,
    trustedDevices?: DesktopOwnerStateSnapshot["trustedDevices"],
  ) => Promise<{
    ownerAuth: OwnerAuthEnvelope
    desktopState: DesktopOwnerStateSnapshot
    server: {
      inventory: {
        rootKeyId: string
        rootPubKey: string
        primaryDeviceLabel: string
        revocationRev: number
        trustedDevices: Array<{
          deviceKeyId: string
          deviceLabel: string
          approvedAt: number
          lastActiveAt: number
          expiresAt: number
          allowedScopes: OwnerCertAllowedScopes
        }>
        ownerAuth: OwnerAuthEnvelope
      }
      revocationList: OwnerRevocationList
    }
  }>
}

export async function createOwnerKeyFixture(ownerUserId: string): Promise<OwnerKeyFixture> {
  const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  const pubKey = bytesToBase64Url(rawPub)
  const keyId = await computeOwnerKeyId(rawPub)
  const signRaw = async (input: string) =>
    bytesToBase64Url(
      new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(input))),
    )

  const signCtrl: OwnerKeyFixture["signCtrl"] = async (payload, scope, minRevocationRev) => {
    const iat = Date.now()
    const exp = iat + 60_000
    const nonce = "nonce_inventory_test_1234"
    const payloadHash = await computeOwnerPayloadHash(payload)
    const signingInput = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
      v: 1, keyId, ownerUserId, scope, nonce, iat, exp, payloadHash, minRevocationRev,
    })
    return {
      v: 1, alg: "ed25519", keyId, pubKey, ownerUserId, scope, nonce, iat, exp, payloadHash,
      sig: await signRaw(signingInput),
      ...(minRevocationRev !== undefined ? { minRevocationRev } : {}),
    }
  }

  const signCrl: OwnerKeyFixture["signCrl"] = async (rev, revokedKeyIds) => {
    const issuedAt = Date.now()
    const base = {
      v: 1 as const,
      ownerUserId,
      rev,
      revokedKeyIds,
      issuedAt,
      expiresAt: issuedAt + OWNER_REVOCATION_MAX_TTL_MS,
      issuerKeyId: keyId,
    }
    return { ...base, issuerSig: await signRaw(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, base)) }
  }

  const issueCert: OwnerKeyFixture["issueCert"] = async (opts) => {
    const now = opts.issuedAt ?? Date.now()
    const enrolledAt = opts.enrolledAt ?? now
    const base = {
      v: 1 as const,
      ownerUserId: opts.ownerUserId ?? ownerUserId,
      deviceKeyId: opts.deviceKeyId,
      devicePubKey: opts.devicePubKey,
      deviceLabel: opts.deviceLabel ?? "Safari Mobile",
      allowedScopes: opts.allowedScopes ?? OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now,
      expiresAt: opts.expiresAt ?? now + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt,
      maxLifetimeExp: opts.maxLifetimeExp ?? enrolledAt + OWNER_DEVICE_MAX_LIFETIME_MS,
      issuerKeyId: keyId,
    }
    return { ...base, issuerSig: await signRaw(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, base)) }
  }

  const makeDesktopState: OwnerKeyFixture["makeDesktopState"] = (devices = [], rev = 1, extra = {}) => {
    const now = Date.now()
    return {
      ownerUserId,
      rootKeyId: keyId,
      rootPubKey: pubKey,
      revocationRev: rev,
      trustedDevices: devices,
      revocationList: {
        v: 1,
        ownerUserId,
        rev,
        revokedKeyIds: [],
        issuedAt: now,
        expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: keyId,
        issuerSig: "A".repeat(86),
      },
      ...extra,
    }
  }

  const makeSignedInventory: OwnerKeyFixture["makeSignedInventory"] = async (
    primaryDeviceLabel,
    rev = 1,
    trustedDevices = [],
  ) => {
    const invDevices = trustedDevices.map((d) => ({
      deviceKeyId: d.deviceKeyId,
      deviceLabel: d.deviceLabel,
      approvedAt: d.approvedAt,
      lastActiveAt: d.lastActiveAt,
      expiresAt: d.expiresAt,
      allowedScopes: d.allowedScopes,
    }))
    const ownerAuth = await signCtrl({
      type: "owner:inventory", ownerUserId, primaryDeviceLabel, trustedDevices: invDevices,
    }, "owner:inventory", rev)
    const desktopState = makeDesktopState(trustedDevices, rev, { isPrimary: true, signedInventory: ownerAuth })
    return {
      ownerAuth,
      desktopState,
      server: {
        inventory: {
          rootKeyId: keyId,
          rootPubKey: pubKey,
          primaryDeviceLabel,
          revocationRev: rev,
          trustedDevices: invDevices,
          ownerAuth,
        },
        revocationList: desktopState.revocationList,
      },
    }
  }

  return {
    privateKey: kp.privateKey, pubKey, keyId, signRaw, signCtrl, signCrl,
    issueCert, makeDesktopState, makeSignedInventory,
  }
}
