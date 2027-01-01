import {
  buildBotAddedPayloadCandidates,
  computeOwnerPayloadHash,
  verifyOwnerControlEnvelope,
  type OwnerAuthEnvelope,
  type OwnerRevocationList,
  type OwnerSecurityInventory,
  type OwnerSignedPayload,
} from "@alook/shared/owner-auth"
import { fetchUserOwnerSecurity } from "./owner-security"
import type { ApiEnv } from "../types"
import { recordAnalyticsEvent } from "./analytics"
import type { ApiWsDoEnv } from "./ws-do-client"

export type BotProfileOwnerAuthCandidate = {
  readonly payload: OwnerSignedPayload
  readonly coversDescription?: boolean
}

export type BotProfileOwnerAuthVerifyResult =
  | {
      ok: true
      verified: boolean
      profileOwnerAuth?: OwnerAuthEnvelope
      proofCoversDescription?: boolean
    }
  | {
      ok: false
      status: 403 | 503
      code: "OWNER_SIG_REQUIRED" | "OWNER_SIG_INVALID" | "OWNER_INVENTORY_UNAVAILABLE"
      error: string
    }

type BotProfileWriteEnv = ApiWsDoEnv & Partial<Pick<ApiEnv, "ANALYTICS">>

export async function verifyBotProfileWriteOwnerAuth(input: {
  env: BotProfileWriteEnv
  ownerUserId: string
  machineId: string
  ownerSigEnforced: boolean
  surface: "bot_patch" | "bot_patch_backfill" | "bot_create"
  ownerAuth?: OwnerAuthEnvelope
  candidates: readonly BotProfileOwnerAuthCandidate[]
  persistProof: boolean
  nowMs?: number
}): Promise<BotProfileOwnerAuthVerifyResult> {
  const startedAt = Date.now()
  const record = (
    target: "verified" | "unsigned_unpinned" | "rejected",
    outcome: "ok" | "error",
    errorCode?: string,
  ) => {
    recordAnalyticsEvent(input.env, {
      kind: "operation",
      name: "owner_auth.bot_profile_write",
      actorId: input.ownerUserId,
      surface: input.surface,
      target,
      outcome,
      ...(errorCode ? { errorCode } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
    })
  }

  if (!input.ownerAuth) {
    if (input.ownerSigEnforced) {
      record("rejected", "error", "owner_sig_required")
      return {
        ok: false,
        status: 403,
        code: "OWNER_SIG_REQUIRED",
        error: "Owner signature is required to update bot profile while device protection is active.",
      }
    }
    record("unsigned_unpinned", "ok")
    return { ok: true, verified: false }
  }

  const fetched = await fetchUserOwnerSecurity<{
    inventory?: OwnerSecurityInventory
    revocationList?: OwnerRevocationList | null
  }>(input.env, input.ownerUserId, "inventory")
  if (!fetched.ok) {
    if (input.ownerSigEnforced) {
      record("rejected", "error", "owner_inventory_unavailable")
      return {
        ok: false,
        status: 503,
        code: "OWNER_INVENTORY_UNAVAILABLE",
        error: "Owner security inventory unavailable — try again shortly.",
      }
    }
    record("unsigned_unpinned", "ok")
    return { ok: true, verified: false }
  }

  const inv = fetched.data.inventory
  const rootPubKey = inv?.rootPubKey?.trim()
  if (!rootPubKey) {
    if (input.ownerSigEnforced) {
      record("rejected", "error", "owner_inventory_unavailable")
      return {
        ok: false,
        status: 503,
        code: "OWNER_INVENTORY_UNAVAILABLE",
        error: "Owner security root key unavailable — try again shortly.",
      }
    }
    record("unsigned_unpinned", "ok")
    return { ok: true, verified: false }
  }

  const nowMs = input.nowMs ?? Date.now()
  const revList = fetched.data.revocationList
  for (const candidate of input.candidates) {
    const hash = await computeOwnerPayloadHash(candidate.payload)
    if (hash !== input.ownerAuth.payloadHash) continue
    const valid = await verifyOwnerControlEnvelope({
      ownerAuth: input.ownerAuth,
      expectedRootPubKey: rootPubKey,
      expectedRootKeyId: inv?.rootKeyId ?? undefined,
      expectedOwnerUserId: input.ownerUserId,
      expectedScope: "bot:bind",
      expectedMachineId: input.machineId,
      expectedPayload: candidate.payload,
      skipPayloadNormalize: true,
      revokedKeyIds: revList?.revokedKeyIds,
      currentRevocationRev: revList?.rev ?? inv?.revocationRev,
      nowMs,
    })
    if (valid) {
      record("verified", "ok")
      return {
        ok: true,
        verified: true,
        ...(input.persistProof ? { profileOwnerAuth: input.ownerAuth } : {}),
        proofCoversDescription: candidate.coversDescription ?? true,
      }
    }
  }

  record("rejected", "error", "owner_sig_invalid")
  return {
    ok: false,
    status: 403,
    code: "OWNER_SIG_INVALID",
    error: "Invalid or expired owner signature for bot profile change.",
  }
}

export function verifyBotAddedWriteOwnerAuth(input: {
  env: BotProfileWriteEnv
  ownerUserId: string
  machineId: string
  ownerSigEnforced: boolean
  ownerAuth?: OwnerAuthEnvelope
  botId?: string
  name: string
  description?: string
  seedMemoryMd?: string
  persistProof: boolean
}): Promise<BotProfileOwnerAuthVerifyResult> {
  return verifyBotProfileWriteOwnerAuth({
    env: input.env,
    ownerUserId: input.ownerUserId,
    machineId: input.machineId,
    ownerSigEnforced: input.ownerSigEnforced,
    surface: "bot_create",
    ownerAuth: input.ownerAuth,
    candidates: input.botId
      ? buildBotAddedPayloadCandidates({
          botId: input.botId,
          name: input.name,
          description: input.description,
          ...(input.seedMemoryMd !== undefined ? { seedMemoryMd: input.seedMemoryMd } : {}),
        }).map((payload) => ({ payload }))
      : [],
    persistProof: input.persistProof,
  })
}
