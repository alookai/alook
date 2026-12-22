/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { createRuntimeHuman, getRuntimeWorker } from "./helpers"

const runtimeEnv = env as unknown as {
  DB: D1Database
  BETTER_AUTH_SECRET: string
}
const worker = getRuntimeWorker(exports)

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

function uniqueHex64(seed: string): Promise<string> {
  return sha256Hex(`fp:${seed}:${crypto.randomUUID()}`)
}

describe("POST /api/community/machines/auto-pair & /auto-pair/exchange (workerd runtime)", () => {
  it("runs fresh auto-pair -> bootstrap exchange -> live daemon identity, preserves manual cmt_ tokens, blocks replay, and blocks duplicate rotation", async () => {
    const alice = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "Alice AutoPair",
    })
    const fp = await uniqueHex64("alice-fresh")
    const proof = `proof_${crypto.randomUUID().replaceAll("-", "")}_extra_entropy`
    const proofHash = await sha256Hex(proof)
    const opId = `op_${crypto.randomUUID().replaceAll("-", "")}`

    // 1. Mint a manual pending cmt_ token first; auto-pair MUST NOT revoke it.
    const manualPairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/pair", {
        method: "POST",
        headers: alice.headers(),
      }),
    )
    expect(manualPairRes.status).toBe(200)
    const manualPair = (await manualPairRes.json()) as { tokenId: string }
    expect(manualPair.tokenId.startsWith("cmt_")).toBe(true)

    // 2. Fresh auto-pair returns 201 with single-use bootstrap token (0 cmk_ in body).
    const autoPairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: opId,
          deviceFingerprint: fp,
          recoveryProofHash: proofHash,
          name: "Alice Studio",
          platform: "darwin",
          arch: "arm64",
        }),
      }),
    )
    expect(autoPairRes.status).toBe(201)
    expect(autoPairRes.headers.get("Cache-Control")).toContain("no-store")
    const autoPairBody = (await autoPairRes.json()) as {
      status: string
      machineId: string
      bootstrapToken: string
      expiresAt: string
    }
    expect(autoPairBody.status).toBe("created")
    expect(autoPairBody.bootstrapToken.startsWith("cmbp_")).toBe(true)
    expect(JSON.stringify(autoPairBody)).not.toContain("cmk_")

    // Manual pending token must still be pending!
    const tokenRow = await runtimeEnv.DB.prepare(
      "SELECT status FROM community_machine_token WHERE id = ?",
    )
      .bind(manualPair.tokenId)
      .first<{ status: string }>()
    expect(tokenRow?.status).toBe("pending")

    // 3. Exchange bootstrap token without human cookie -> returns working cmk_ credential.
    const exchangeRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machineId: autoPairBody.machineId,
          bootstrapToken: autoPairBody.bootstrapToken,
          deviceFingerprint: fp,
          hostname: "alice-studio.local",
          version: "0.1.115",
        }),
      }),
    )
    expect(exchangeRes.status).toBe(200)
    expect(exchangeRes.headers.get("Cache-Control")).toContain("no-store")
    const exchangeBody = (await exchangeRes.json()) as {
      machineId: string
      ownerUserId: string
      machineKey: string
      credential: string
      sessionOutcome: string
    }
    expect(exchangeBody.machineId).toBe(autoPairBody.machineId)
    expect(exchangeBody.ownerUserId).toBe(alice.user.id)
    expect(exchangeBody.machineKey.startsWith("cmk_")).toBe(true)
    expect(exchangeBody.credential).toBe(exchangeBody.machineKey)

    // 4. Minted cmk_ works on existing daemon auth endpoint.
    const identityRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/identity", {
        method: "GET",
        headers: { Authorization: `Bearer ${exchangeBody.machineKey}` },
      }),
    )
    expect(identityRes.status).toBe(200)
    await expect(identityRes.json()).resolves.toEqual({
      machineId: autoPairBody.machineId,
      ownerUserId: alice.user.id,
    })

    // 5. Replaying exchange fails closed (409).
    const replayRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machineId: autoPairBody.machineId,
          bootstrapToken: autoPairBody.bootstrapToken,
          deviceFingerprint: fp,
        }),
      }),
    )
    expect(replayRes.status).toBe(409)

    // 6. Duplicate auto-pair (even with original proof after exchange) returns 409 and never rotates cmk_.
    const dupRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: opId,
          deviceFingerprint: fp,
          recoveryProofHash: proofHash,
          recoveryProof: proof,
        }),
      }),
    )
    expect(dupRes.status).toBe(409)
    await expect(dupRes.json()).resolves.toMatchObject({
      error: {
        message: "device_already_paired",
        details: [autoPairBody.machineId],
      },
    })

    const stillAlive = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/identity", {
        method: "GET",
        headers: { Authorization: `Bearer ${exchangeBody.machineKey}` },
      }),
    )
    expect(stillAlive.status).toBe(200)
  })

  it("supports one-shot unclaimed recovery, enforces plan limits, isolates users, and cascades on machine delete", async () => {
    const alice = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "Alice Recovery",
    })
    const bob = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "Bob Isolated",
    })
    const fp1 = await uniqueHex64("recover-1")
    const fp2 = await uniqueHex64("recover-2")
    const proof = `proof_${crypto.randomUUID().replaceAll("-", "")}_extra_entropy`
    const proofHash = await sha256Hex(proof)
    const opId = `op_${crypto.randomUUID().replaceAll("-", "")}`

    const createdRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: opId,
          deviceFingerprint: fp1,
          recoveryProofHash: proofHash,
          name: "Alice Laptop",
        }),
      }),
    )
    expect(createdRes.status).toBe(201)
    const created = (await createdRes.json()) as { machineId: string; bootstrapToken: string }

    // Bob cannot recover Alice's operationId/device or exchange Alice's machine with wrong fp;
    // Bob gets his own independent machine for fp1.
    const bobRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: bob.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: opId,
          deviceFingerprint: fp1,
          recoveryProofHash: proofHash,
          recoveryProof: proof,
        }),
      }),
    )
    expect(bobRes.status).toBe(201)
    const bobBody = (await bobRes.json()) as { machineId: string }
    expect(bobBody.machineId).not.toBe(created.machineId)

    // Alice's second distinct device hits free-plan limit (409 MACHINE_LIMIT_REACHED) with zero orphan claim rows.
    const overLimitRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: `op_${crypto.randomUUID().replaceAll("-", "")}`,
          deviceFingerprint: fp2,
          recoveryProofHash: proofHash,
        }),
      }),
    )
    expect(overLimitRes.status).toBe(409)
    await expect(overLimitRes.json()).resolves.toMatchObject({
      error: { message: "MACHINE_LIMIT_REACHED" },
    })

    // Alice's dropped-HTTP one-shot recovery succeeds even while at plan limit (existing claim, no new machine!).
    const recoveredRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: opId,
          deviceFingerprint: fp1,
          recoveryProofHash: proofHash,
          recoveryProof: proof,
        }),
      }),
    )
    expect(recoveredRes.status).toBe(200)
    const recovered = (await recoveredRes.json()) as {
      status: string
      machineId: string
      bootstrapToken: string
    }
    expect(recovered.status).toBe("recovered")
    expect(recovered.machineId).toBe(created.machineId)
    expect(recovered.bootstrapToken).not.toBe(created.bootstrapToken)

    // Second recovery fails closed (409).
    const secondRecover = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: opId,
          deviceFingerprint: fp1,
          recoveryProofHash: proofHash,
          recoveryProof: proof,
        }),
      }),
    )
    expect(secondRecover.status).toBe(409)

    // Deleting Alice's machine cascades community_machine_device_claim, allowing a fresh auto-pair.
    const delRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/machines/${created.machineId}`, {
        method: "DELETE",
        headers: alice.headers(),
      }),
    )
    expect(delRes.status).toBe(204)

    const rePairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: `op_${crypto.randomUUID().replaceAll("-", "")}`,
          deviceFingerprint: fp1,
          recoveryProofHash: proofHash,
        }),
      }),
    )
    expect(rePairRes.status).toBe(201)
    const rePaired = (await rePairRes.json()) as { machineId: string }
    expect(rePaired.machineId).not.toBe(created.machineId)
  })

  it("blocks duplicate auto-pair after legacy /daemon/activate with deviceFingerprint", async () => {
    const alice = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "Alice Legacy",
    })
    const fp = await uniqueHex64("legacy-activate")
    const proofHash = await sha256Hex("proof_secret_0123456789abcdef0123456789")

    const pairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/pair", {
        method: "POST",
        headers: alice.headers(),
      }),
    )
    expect(pairRes.status).toBe(200)
    const { tokenId } = (await pairRes.json()) as { tokenId: string }

    const actRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenId}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostname: "legacy-host",
          platform: "darwin",
          arch: "arm64",
          deviceFingerprint: fp,
        }),
      }),
    )
    expect(actRes.status).toBe(200)
    const activated = (await actRes.json()) as { machineId: string; credential: string }

    const autoPairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: `op_${crypto.randomUUID().replaceAll("-", "")}`,
          deviceFingerprint: fp,
          recoveryProofHash: proofHash,
        }),
      }),
    )
    expect(autoPairRes.status).toBe(409)
    await expect(autoPairRes.json()).resolves.toMatchObject({
      error: {
        message: "device_already_paired",
        details: [activated.machineId],
      },
    })

    // Original legacy credential must remain active (zero silent rotation).
    const identityRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/identity", {
        method: "GET",
        headers: { Authorization: `Bearer ${activated.credential}` },
      }),
    )
    expect(identityRes.status).toBe(200)
  })

  it("rejects in-flight bootstrap exchange with 401 invalid_bootstrap_token when owner is soft-deleted, minting 0 credentials and leaving machine untouched", async () => {
    const alice = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "Alice SoftDeleted",
    })
    const fp = await uniqueHex64("soft-deleted-exchange")
    const proofHash = await sha256Hex("proof_secret_0123456789abcdef0123456789")

    const autoPairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair", {
        method: "POST",
        headers: alice.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          operationId: `op_${crypto.randomUUID().replaceAll("-", "")}`,
          deviceFingerprint: fp,
          recoveryProofHash: proofHash,
          name: "Before Delete",
          hostname: "before-delete.local",
        }),
      }),
    )
    expect(autoPairRes.status).toBe(201)
    const created = (await autoPairRes.json()) as { machineId: string; bootstrapToken: string }

    const beforeMachine = await runtimeEnv.DB.prepare(
      "SELECT hostname, daemon_version, updated_at FROM community_machine WHERE id = ?",
    )
      .bind(created.machineId)
      .first<{ hostname: string; daemon_version: string; updated_at: string }>()
    expect(beforeMachine?.hostname).toBe("before-delete.local")

    // Soft-delete the owner before the daemon exchanges the in-flight bootstrap token.
    await runtimeEnv.DB.prepare("UPDATE user SET deletedAt = ? WHERE id = ?")
      .bind("2026-12-23T01:00:00.000Z", alice.user.id)
      .run()

    const exchangeRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machineId: created.machineId,
          bootstrapToken: created.bootstrapToken,
          deviceFingerprint: fp,
          hostname: "after-delete-mutated.local",
          version: "0.1.115",
        }),
      }),
    )
    expect(exchangeRes.status).toBe(401)
    expect(exchangeRes.headers.get("Cache-Control")).toContain("no-store")
    await expect(exchangeRes.json()).resolves.toMatchObject({
      code: "invalid_bootstrap_token",
    })

    const creds = await runtimeEnv.DB.prepare(
      "SELECT COUNT(*) AS n FROM community_machine_credential WHERE machine_id = ?",
    )
      .bind(created.machineId)
      .first<{ n: number }>()
    expect(creds?.n).toBe(0)

    const afterMachine = await runtimeEnv.DB.prepare(
      "SELECT hostname, daemon_version, updated_at FROM community_machine WHERE id = ?",
    )
      .bind(created.machineId)
      .first<{ hostname: string; daemon_version: string; updated_at: string }>()
    expect(afterMachine).toEqual(beforeMachine)
  })
})
