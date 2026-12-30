import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { computeOwnerPayloadHash, computeSha256Hex } from "@alook/shared/owner-auth"

const runtime = vi.hoisted(() => ({
  tauri: true,
  desktop: true,
  invoke: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  sessionUser: null as { id?: string; name?: string; discriminator?: string } | null,
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => runtime.tauri,
  isDesktop: () => runtime.desktop,
  tauriInvoke: (cmd: string, args?: Record<string, unknown>) => runtime.invoke(cmd, args),
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (event: Record<string, unknown>) => runtime.trackAnalyticsEvent(event),
}))

vi.mock("@/lib/auth-session", () => ({
  authClient: {
    $store: {
      atoms: {
        session: {
          get: () => ({ data: runtime.sessionUser ? { user: runtime.sessionUser } : null }),
        },
      },
    },
  },
}))

import { buildImPolicyControlSpec, buildImPolicyUpdateSpec } from "@/hooks/community/im-policy-sign"
import {
  clearDesktopOwnerAuthCaches,
  onOwnerAuthRequired,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
  setDesktopRole,
  withOwnerSign,
} from "./egress-stub"
import {
  bootstrapLocalDaemonOwnerTrust,
  cancelDeviceChallengeOnDesktop,
  finishDevicePairingOnDesktop,
  getDesktopOwnerPublicKey,
  getDesktopOwnerState,
  handleIncomingOwnerDeviceFrame,
  isDesktopOwnerAuthAvailable,
  prepareRebindPrimaryOnDesktop,
  prepareSignedHttpRequest,
  renewDeviceCertOnDesktop,
  resetOwnerSignerForTest,
  resolveCurrentOwnerHandle,
  revokeDeviceOnDesktop,
  sendDeviceApprove,
  sendDeviceChallenge,
  sendDeviceReject,
  startDevicePairingOnDesktop,
  subscribeOwnerDeviceRejects,
  subscribeOwnerDeviceRequests,
  subscribeOwnerDeviceSubmits,
} from "./owner-signer"

const ROOT_PUB = "A".repeat(43)
const ROOT_ID = "K".repeat(22)
const DEV_PUB = "B".repeat(43)
const DEV_ID = "D".repeat(22)
const SIG = "S".repeat(86)
const PAKE_PT = "P".repeat(87)
const CONFIRM_TAG = "C".repeat(43)

const sampleCrl = {
  v: 1 as const,
  ownerUserId: "u_alice",
  rev: 1,
  revokedKeyIds: [],
  issuedAt: 1_750_000_000_000,
  expiresAt: 1_750_000_000_000 + 7 * 86_400_000,
  issuerKeyId: ROOT_ID,
  issuerSig: SIG,
}
const sampleCert = {
  v: 1 as const,
  ownerUserId: "u_alice",
  deviceKeyId: DEV_ID,
  devicePubKey: DEV_PUB,
  deviceLabel: "iPhone",
  allowedScopes: "all_delegatable" as const,
  issuedAt: 1_750_000_000_000,
  expiresAt: 1_751_209_600_000,
  enrolledAt: 1_750_000_000_000,
  maxLifetimeExp: 1_757_776_000_000,
  issuerKeyId: ROOT_ID,
  issuerSig: SIG,
}

async function mockEnvelope(req: { kind: string; scope?: string; machineId?: string; payload: unknown }) {
  const scope = req.kind === "message" ? "message:send" : (req.scope ?? "pii:manage")
  return {
    v: 1 as const,
    alg: "ed25519" as const,
    keyId: ROOT_ID,
    pubKey: ROOT_PUB,
    ownerUserId: "u_alice",
    ...(req.machineId ? { machineId: req.machineId } : {}),
    scope,
    nonce: "N".repeat(22),
    iat: 1_750_000_000_000,
    ...(scope === "message:send" ? {} : { exp: 1_750_000_120_000 }),
    payloadHash: await computeOwnerPayloadHash(req.payload),
    sig: SIG,
  }
}

describe("owner-signer V3 (Desktop 4-command IPC, single-IPC inventory & typed request signing)", () => {
  beforeEach(() => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.invoke.mockReset()
    runtime.trackAnalyticsEvent.mockReset()
    runtime.sessionUser = { id: "u_alice", name: "gus", discriminator: "1813" }
    resetOwnerStubForTest()
    resetOwnerSignerForTest()
  })

  afterEach(() => {
    resetOwnerStubForTest()
    resetOwnerSignerForTest()
  })

  it("wraps all 4 V3 Desktop commands, supports CancelChallenge, and latches outdated shells", async () => {
    runtime.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_get_state") {
        return {
          ownerUserId: "u_alice",
          rootKeyId: ROOT_ID,
          rootPubKey: ROOT_PUB,
          revocationRev: 1,
          trustedDevices: [],
          revocationList: sampleCrl,
        }
      }
      if (cmd === "owner_auth_sync_local_daemon") {
        const mode = (args?.request as { mode: string }).mode
        return mode === "rebind"
          ? { status: "ready", pubKey: ROOT_PUB, keyId: ROOT_ID }
          : { status: "bootstrapped", pubKey: ROOT_PUB, keyId: ROOT_ID }
      }
      if (cmd === "owner_auth_pairing") {
        const action = (args?.request as { action: string }).action
        if (action === "startPairing") {
          return {
            status: "started",
            requestId: "req_1",
            code: "482917",
            pakeA: PAKE_PT,
            ownerRootPubKey: ROOT_PUB,
            rootKeyId: ROOT_ID,
          }
        }
        if (action === "cancelChallenge") return { status: "cancelled", cleared: true }
        if (action === "finishPairing") {
          return { status: "approved", cert: sampleCert, minRevocationRev: 1, confirmA: CONFIRM_TAG }
        }
        if (action === "renewDevice") return { cert: sampleCert, minRevocationRev: 1 }
        if (action === "revokeDevice") {
          return {
            status: "revoked",
            revocationList: sampleCrl,
            trustedDevices: [],
            revocationRev: 2,
            daemonSynced: true,
          }
        }
      }
      return null
    })

    expect(isDesktopOwnerAuthAvailable()).toBe(true)
    expect(resolveCurrentOwnerHandle("u_alice")).toBe("@gus#1813")
    expect(await getDesktopOwnerPublicKey()).toEqual({ ownerUserId: "u_alice", keyId: ROOT_ID, pubKey: ROOT_PUB })

    const [b1, b2] = await Promise.all([
      bootstrapLocalDaemonOwnerTrust(),
      bootstrapLocalDaemonOwnerTrust(),
    ])
    expect(b1).toEqual({ status: "bootstrapped", pubKey: ROOT_PUB, keyId: ROOT_ID })
    expect(b2).toEqual(b1)
    expect(runtime.invoke).toHaveBeenCalledWith("owner_auth_sync_local_daemon", {
      request: { mode: "bootstrap", ownerHandle: "@gus#1813" },
    })

    expect(await prepareRebindPrimaryOnDesktop("Mac")).toEqual({
      status: "ready",
      pubKey: ROOT_PUB,
      keyId: ROOT_ID,
    })
    expect((await startDevicePairingOnDesktop({
      requestId: "req_1",
      deviceLabel: "iPhone",
      requestedScopes: "all_delegatable",
    }))?.status).toBe("started")
    expect(await cancelDeviceChallengeOnDesktop("req_1")).toBe(true)
    expect((await finishDevicePairingOnDesktop({
      requestId: "req_1",
      devicePubKey: DEV_PUB,
      deviceLabel: "iPhone",
      pakeB: PAKE_PT,
      confirmB: CONFIRM_TAG,
    }))?.status).toBe("approved")
    expect((await renewDeviceCertOnDesktop({
      currentCert: sampleCert,
      renewPopSig: SIG,
      iat: 1_750_000_000_000,
      nonce: "N".repeat(22),
    }))?.cert.deviceKeyId).toBe(DEV_ID)
    expect((await revokeDeviceOnDesktop(DEV_ID))?.status).toBe("revoked")

    // Verify WS responder & listener helpers (including subscribeOwnerDeviceSubmits/Rejects) are wired cleanly.
    const rejectedIds: string[] = []
    const unsubReq = subscribeOwnerDeviceRequests(() => {})
    const unsubSub = subscribeOwnerDeviceSubmits(() => {})
    const unsubRej = subscribeOwnerDeviceRejects((f) => rejectedIds.push(f.requestId))
    handleIncomingOwnerDeviceFrame({ type: "owner_device:reject", requestId: "req_cancel_1", reason: "cancelled" })
    expect(rejectedIds).toEqual(["req_cancel_1"])
    expect(sendDeviceChallenge({
      requestId: "req_1",
      ownerRootPubKey: ROOT_PUB,
      rootKeyId: ROOT_ID,
      pakeA: PAKE_PT,
    })).toBe(false)
    expect(sendDeviceApprove({
      requestId: "req_1", ownerRootPubKey: ROOT_PUB, cert: sampleCert, confirmA: CONFIRM_TAG,
    })).toBe(false)
    expect(sendDeviceReject({ requestId: "req_1", reason: "wrong_code", attemptsLeft: 2 })).toBe(false)
    unsubReq()
    unsubSub()
    unsubRej()

    // Structured 0-PII errorCode telemetry on Keychain / bridge / outdated-shell errors (even when rethrow=false).
    runtime.invoke.mockRejectedValueOnce(new Error("[keychain_locked] macOS Keychain load failed (OSStatus -25308)"))
    expect(await getDesktopOwnerState()).toBeNull()
    expect(runtime.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "operation", name: "owner_auth.desktop_ipc", outcome: "error", errorCode: "keychain_locked",
    })
    runtime.invoke.mockRejectedValueOnce(new Error("[bridge_unavailable] local daemon bridge target unavailable"))
    expect(await bootstrapLocalDaemonOwnerTrust()).toBeNull()
    expect(runtime.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "operation", name: "owner_auth.desktop_ipc", outcome: "error", errorCode: "bridge_unavailable",
    })
    // Outdated binary error latches Desktop auth off cleanly AND records allowlisted outdated_native telemetry.
    runtime.invoke.mockRejectedValueOnce(new Error("Command owner_auth_get_state not found"))
    expect(await getDesktopOwnerState()).toBeNull()
    expect(isDesktopOwnerAuthAvailable()).toBe(false)
    expect(runtime.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "operation", name: "owner_auth.desktop_ipc", outcome: "error", errorCode: "outdated_native",
    })
  })

  it("signs typed deltas, multi-bot binds, single-IPC inventory, messages, and auth events", async () => {
    const signedInvEnv = await mockEnvelope({
      kind: "control",
      scope: "owner:inventory",
      payload: {
        type: "owner:inventory",
        ownerUserId: "u_alice",
        primaryDeviceLabel: "MacBook Pro",
        trustedDevices: [],
      },
    })
    runtime.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_get_state") {
        return {
          ownerUserId: "u_alice",
          rootKeyId: ROOT_ID,
          rootPubKey: ROOT_PUB,
          revocationRev: 1,
          trustedDevices: [],
          revocationList: sampleCrl,
          signedInventory: signedInvEnv,
        }
      }
      if (cmd === "owner_auth_sign") {
        return mockEnvelope(args?.request as { kind: string; scope?: string; machineId?: string; payload: unknown })
      }
      return null
    })
    rememberActiveOwnerUserId("u_alice")
    setAccountProtectionEnabled("u_alice", true)

    // 1. Minimal im:policy control specs (direct kind: "control", zero kind: "im_policy" indirection).
    const allowSpec = buildImPolicyControlSpec({
      botId: "bot_1",
      triggerId: "wh_1",
      machineId: "cm_1",
      provider: "gmail",
      action: "allow_sender",
      senderId: "Alice@Example.com",
    })
    const allowRes = await prepareSignedHttpRequest(
      "/api/community/bots/bot_1/webhooks/wh_1/allow-sender",
      withOwnerSign({ method: "POST", body: JSON.stringify({ senderId: "Alice@Example.com" }) }, allowSpec),
    )
    const allowBody = JSON.parse(String(allowRes?.body))
    expect(allowBody.ownerAuth.scope).toBe("im:policy")
    expect(allowBody.ownerAuth.payloadHash).toBe(await computeOwnerPayloadHash({
      type: "im:config_sync",
      botId: "bot_1",
      triggerId: "wh_1",
      provider: "gmail",
      action: "allow_sender",
      senderId: "alice@example.com",
    }))

    const toggleSpec = buildImPolicyUpdateSpec({
      botId: "bot_1",
      triggerId: "wh_1",
      machineId: "cm_1",
      provider: "wechat",
      existing: { name: "WeChat Support", enabled: true, accessPolicy: "allowlist", allowedSenders: ["wx_1"] },
      patch: { enabled: false },
    })
    const toggleRes = await prepareSignedHttpRequest(
      "/api/community/bots/bot_1/webhooks/wh_1",
      withOwnerSign({ method: "PATCH", body: JSON.stringify({ enabled: false }) }, toggleSpec),
    )
    expect(JSON.parse(String(toggleRes?.body)).ownerAuth.payloadHash).toBe(await computeOwnerPayloadHash({
      type: "im:config_sync",
      botId: "bot_1",
      triggerId: "wh_1",
      provider: "wechat",
      action: "set_enabled",
      enabled: false,
    }))

    // Partial non-toggle IM trigger update merges existing trigger fields before hashing upsert payload!
    const partialSpec = buildImPolicyUpdateSpec({
      botId: "bot_1",
      triggerId: "wh_2",
      machineId: "cm_1",
      provider: "gmail",
      existing: {
        name: "Inbox Alerts",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: ["boss@example.com"],
        instruction: "Old prompt",
        accountEmail: "owner@example.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "allowed_senders",
      },
      patch: { instruction: "  New prompt  " },
    })
    const partialRes = await prepareSignedHttpRequest(
      "/api/community/bots/bot_1/webhooks/wh_2",
      withOwnerSign({ method: "PATCH", body: JSON.stringify({ instruction: "  New prompt  " }) }, partialSpec),
    )
    expect(JSON.parse(String(partialRes?.body)).ownerAuth.payloadHash).toBe(await computeOwnerPayloadHash({
      type: "im:config_sync",
      botId: "bot_1",
      triggerId: "wh_2",
      provider: "gmail",
      action: "upsert",
      name: "Inbox Alerts",
      enabled: true,
      accessPolicy: "allowlist",
      allowedSenders: ["boss@example.com"],
      instruction: "New prompt",
      accountEmail: "owner@example.com",
      outboundPolicy: "approval_required",
      readScope: "allowed_senders",
      folderOrLabel: "INBOX",
    }))

    // 2. Multi-bot DM creation request signs independent ownerAuthByBotId per bot including description.
    const multiRes = await prepareSignedHttpRequest(
      "/api/community/bots/creation-requests/cr_1",
      withOwnerSign(
        { method: "PATCH", body: JSON.stringify({ decision: "approve" }) },
        {
          kind: "multi_bot_bind",
          bots: [
            { botId: "bot_a", machineId: "cm_1", name: "Alpha", description: "Helper A" },
            { botId: "bot_b", machineId: "cm_2", name: "Beta" },
          ],
        },
      ),
    )
    const multiBody = JSON.parse(String(multiRes?.body))
    expect(Object.keys(multiBody.ownerAuthByBotId).sort()).toEqual(["bot_a", "bot_b"])
    expect(multiBody.ownerAuthByBotId.bot_a.payloadHash).toBe(await computeOwnerPayloadHash({
      type: "bot:added",
      botId: "bot_a",
      name: "Alpha",
      description: "Helper A",
    }))

    // 3. Pre-signed PUT /owner-security/inventory passes through with 0 extra Tauri IPC calls!
    runtime.invoke.mockClear()
    const preSignedInv = await prepareSignedHttpRequest("/api/community/owner-security/inventory", {
      method: "PUT",
      body: JSON.stringify({ primaryDeviceLabel: "MacBook Pro", trustedDevices: [], ownerAuth: signedInvEnv }),
    })
    expect(runtime.invoke).not.toHaveBeenCalled()
    expect(JSON.parse(String(preSignedInv?.body)).ownerAuth).toEqual(signedInvEnv)

    // Dual-signed bot delete / update (ownerAuth + remoteTeardownOwnerAuth) + diagnostics clientNonce.
    const delRes = await prepareSignedHttpRequest(
      "/api/community/bots/bot_1",
      withOwnerSign(
        { method: "DELETE", body: JSON.stringify({}) },
        {
          kind: "control", scope: "bot:delete", machineId: "cm_1",
          payload: { type: "bot:delete", botId: "bot_1" },
          secondaryControl: {
            field: "remoteTeardownOwnerAuth", scope: "local_clones:teardown_remote",
            payload: { type: "local_clones:teardown_remote", agentId: "bot_1" },
          },
        },
      ),
    )
    const delBody = JSON.parse(String(delRes?.body))
    expect(delBody.ownerAuth.scope).toBe("bot:delete")
    expect(delBody.remoteTeardownOwnerAuth.scope).toBe("local_clones:teardown_remote")

    // 4. Message send with canonical conversationRef, #seq replyToRef, attachmentIds & forward.
    const msgRes = await prepareSignedHttpRequest(
      "/api/community/channels/ch_1/messages",
      withOwnerSign(
        {
          method: "POST",
          body: JSON.stringify({
            content: "hello",
            attachments: ["att_2", "att_1"],
            replyToId: "msg_parent_42",
          }),
        },
        {
          kind: "message", conversationRef: "/.dm/gus#1813/#583",
          replyToRef: "#42", dmRecipientHandle: "@Maia#6751",
        },
      ),
    )
    const msgBody = JSON.parse(String(msgRes?.body))
    expect(msgBody.ownerMessageAuth.envelope.scope).toBe("message:send")
    expect(msgBody.ownerMessageAuth.attachmentIds).toEqual(["att_2", "att_1"])
    expect(msgBody.ownerMessageAuth.envelope.payloadHash).toBe(await computeOwnerPayloadHash({
      type: "message:send",
      conversationRef: "/.dm/gus#1813/#583",
      dmRecipientHandle: "maia#6751",
      senderUserId: "u_alice",
      clientMsgId: msgBody.ownerMessageAuth.clientMsgId,
      textHash: await computeSha256Hex("hello"),
      attachmentIds: ["att_1", "att_2"],
      replyToRef: "#42",
    }))

    // Unbound 1:1 DM without dmRecipientHandle fails closed when signing is active (Claudette P1-1).
    await expect(prepareSignedHttpRequest(
      "/api/community/channels/ch_1/messages",
      withOwnerSign(
        { method: "POST", body: JSON.stringify({ content: "unbound dm" }) },
        { kind: "message", conversationRef: "/.dm/gus#1813", replyToRef: null },
      ),
    )).rejects.toMatchObject({ code: "OWNER_SIGN_META_UNAVAILABLE" })

    const fwdRes = await prepareSignedHttpRequest(
      "/api/community/messages/forward",
      withOwnerSign(
        {
          method: "POST",
          body: JSON.stringify({ targetChannelId: "ch_2", messageIds: ["m1", "m2", "m1"], comment: " FYI " }),
        },
        { kind: "message", conversationRef: "/Alook#5620/general" },
      ),
    )
    const fwdBody = JSON.parse(String(fwdRes?.body))
    expect(fwdBody.ownerMessageAuth.envelope.payloadHash).toBe(await computeOwnerPayloadHash({
      type: "message:forward",
      conversationRef: "/Alook#5620/general",
      senderUserId: "u_alice",
      clientMsgId: fwdBody.ownerMessageAuth.clientMsgId,
      commentHash: await computeSha256Hex("FYI"),
      sourceMessageIds: ["m1", "m2"],
    }))

    // 5. Desktop native dialog Cancel & Keychain failure fail closed (Claudette P0-3) — NEVER send unsigned!
    runtime.invoke.mockResolvedValueOnce(null)
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", body: JSON.stringify({}) },
        { kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" } },
      ),
    )).rejects.toMatchObject({ code: "OWNER_SIGN_CANCELLED" })

    runtime.invoke.mockRejectedValueOnce(new Error("[keychain_locked] macOS Keychain locked"))
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", body: JSON.stringify({}) },
        { kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" } },
      ),
    )).rejects.toMatchObject({ code: "OWNER_SIGN_FAILED" })

    // 6. Unpinned Web/Mobile (no rootKeyId) emits 0 auth-required events and passes unsigned cleanly (P0-COL1).
    runtime.tauri = false
    runtime.desktop = false
    const events: string[] = []
    const unsub = onOwnerAuthRequired((e) => events.push(`${e.kind}:${e.scope}`))
    const unpinnedRes = await prepareSignedHttpRequest(
      "/api/community/channels/ch_1/messages",
      withOwnerSign(
        { method: "POST", authenticationAccount: "u_unpinned", body: JSON.stringify({ content: "hi" }) },
        { kind: "message", conversationRef: "/Alook#5620/general", replyToRef: null },
      ),
      undefined,
      async () => ({ inventory: {} }),
    )
    expect(JSON.parse(String(unpinnedRes?.body)).ownerMessageAuth).toBeUndefined()
    expect(events).toEqual([])

    // 7. Protected Web/Mobile ALWAYS fails closed even WITHOUT enforce: true (RT-P1-1 / Claudette P0-3).
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", authenticationAccount: "u_protected", body: JSON.stringify({}) },
        {
          kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" },
        },
      ),
      undefined,
      async () => ({ inventory: { rootKeyId: ROOT_ID } }),
    )).rejects.toMatchObject({ code: "OWNER_AUTH_REQUIRED" })
    expect(events).toEqual(["control:machine:delete"])

    // 7b. R9 P0-4 / P2-4: Web/Mobile probe 5xx / null fails closed and NEVER caches false!
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", authenticationAccount: "u_web_null", body: JSON.stringify({}) },
        {
          kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" },
        },
      ),
      undefined,
      async () => undefined,
    )).rejects.toMatchObject({ code: "OWNER_PROTECTION_CHECK_FAILED" })

    // 8. Secondary Desktop bypasses local Keychain `owner_auth_sign` and uses IDB cert / fails closed (Claudette P0-2).
    runtime.tauri = true
    runtime.desktop = true
    runtime.invoke.mockClear()
    setDesktopRole("u_sec_desktop", "secondary_desktop")
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", authenticationAccount: "u_sec_desktop", body: JSON.stringify({}) },
        {
          kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" },
        },
      ),
      undefined,
      async () => ({ inventory: { rootKeyId: ROOT_ID } }),
    )).rejects.toMatchObject({ code: "OWNER_AUTH_REQUIRED" })
    expect(runtime.invoke).not.toHaveBeenCalled()

    // 9. Desktop /inventory 5xx fails closed instead of silently sending unsigned (RT-P1-1).
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", authenticationAccount: "u_5xx_desktop", body: JSON.stringify({}) },
        {
          kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" },
        },
      ),
      undefined,
      async () => { throw new Error("500 internal error") },
    )).rejects.toMatchObject({ code: "OWNER_PROTECTION_CHECK_FAILED" })
    unsub()

    // Direct control signing works cleanly on Desktop via prepareSignedHttpRequest.
    runtime.tauri = true
    runtime.desktop = true
    const desktopDel = await prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", body: JSON.stringify({}) },
        { kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" } },
      ),
    )
    expect(JSON.parse(String(desktopDel?.body)).ownerAuth.scope).toBe("machine:delete")

    // Explicit opt-in OFF on Desktop: skips owner_auth_sign completely (0 Keychain/dialog calls).
    runtime.invoke.mockClear()
    const desktopOff = await prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", authenticationAccount: "u_opt_out", body: JSON.stringify({}) },
        { kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" } },
      ),
      undefined,
      async () => ({ inventory: {} }),
    )
    expect(JSON.parse(String(desktopOff?.body)).ownerAuth).toBeUndefined()
    expect(runtime.invoke).not.toHaveBeenCalled()

    // V11 Own P2-2: resolveDesktopSigningRole probes /inventory even when accountProtectionEnabled
    // is already cached true (so an unprimed Secondary Desktop never signs with its own local key!).
    resetOwnerSignerForTest()
    resetOwnerStubForTest()
    setAccountProtectionEnabled("u_cached_prot", true)
    runtime.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "owner_auth_get_state") {
        return {
          ownerUserId: "u_cached_prot",
          rootKeyId: "OTHER_LOCAL_ROOT_ID_123",
          rootPubKey: DEV_PUB,
          revocationRev: 0,
          isPrimary: false,
          trustedDevices: [],
          revocationList: sampleCrl,
        }
      }
      if (cmd === "owner_auth_sync_local_daemon") {
        return { status: "rebound", pubKey: ROOT_PUB, keyId: ROOT_ID }
      }
      throw new Error(`unexpected ipc ${cmd}`)
    })
    const probeSpy = vi.fn(async () => ({ inventory: { rootKeyId: ROOT_ID } }))
    await expect(prepareSignedHttpRequest(
      "/api/community/machines/cm_1",
      withOwnerSign(
        { method: "DELETE", authenticationAccount: "u_cached_prot", body: JSON.stringify({}) },
        {
          kind: "control", scope: "machine:delete", machineId: "cm_1",
          payload: { type: "machine:delete", machineId: "cm_1" },
        },
      ),
      undefined,
      probeSpy,
    )).rejects.toMatchObject({ code: "OWNER_AUTH_REQUIRED" })
    expect(probeSpy).toHaveBeenCalledTimes(1)

    // V11 Track B P2-2: bootstrapLocalDaemonOwnerTrust accepts "rebound" status cleanly.
    expect(await bootstrapLocalDaemonOwnerTrust("@gus#1813")).toEqual({
      status: "rebound", pubKey: ROOT_PUB, keyId: ROOT_ID,
    })

    clearDesktopOwnerAuthCaches()
  })
})
