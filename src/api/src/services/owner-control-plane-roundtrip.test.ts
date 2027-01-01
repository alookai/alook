import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  buildScheduleEventPrompt,
  makeRuntimeConfig,
  validateCommunityName,
  type HostCommand,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { normalizeStrictEmailAddress } from "@alook/shared/email-trigger-contract"
import {
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  normalizeOwnerSignedPayload,
  type OwnerAuthEnvelope,
  type OwnerRevocationList,
  type OwnerSignedPayload,
} from "@alook/shared/owner-auth"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { DaemonGateway } from "../../../daemon/src/auth/daemon-gateway"
import {
  OwnerTrustStore,
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
} from "../../../daemon/src/auth/owner-trust-store"
import { makeApiEnv } from "../routes/route-test-helpers"

const harness = vi.hoisted(() => ({
  db: null as Database | null,
}))

vi.mock("./db", () => ({
  getDb: () => harness.db!,
  getPrimaryDb: () => harness.db!,
}))

import { app } from "../app"

const SECRET = "owner-ctrl-roundtrip-secret"
const OWNER_ID = "usr_owner_rt"
const BOT_ID = "bot_aaaaaaaaaaaaaaaaaaaa"
const MACHINE_ID = "cm_pinned_rt"
const UNPINNED_MACHINE_ID = "cm_unpinned_rt"
const SESSION_TOKEN = "tok_owner_ctrl_rt"
const DAEMON_TOKEN = "cmk_owner_ctrl_roundtrip_secret_0001"

interface KeyPair {
  priv: crypto.KeyObject
  pubKey: string
  keyId: string
  sign: (input: string) => string
}

function makeKeyPair(): KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const spki = publicKey.export({ format: "der", type: "spki" })
  const rawPub = spki.subarray(spki.length - 32)
  return {
    priv: privateKey,
    pubKey: rawPub.toString("base64url"),
    keyId: computeOwnerKeyIdSync(rawPub),
    sign: (input: string) => crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url"),
  }
}

function signControlEnvelope(
  root: KeyPair,
  args: {
    scope: OwnerAuthEnvelope["scope"]
    payload: OwnerSignedPayload
    machineId?: string
    nowMs: number
  },
): OwnerAuthEnvelope {
  const normalized = normalizeOwnerSignedPayload(args.payload)
  const payloadHash = computeOwnerPayloadHashSync(normalized)
  const nonce = crypto.randomBytes(16).toString("base64url")
  const exp = args.nowMs + 120_000
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
    v: 1,
    keyId: root.keyId,
    ownerUserId: OWNER_ID,
    ...(args.machineId ? { machineId: args.machineId } : {}),
    scope: args.scope,
    nonce,
    iat: args.nowMs,
    exp,
    payloadHash,
  })
  return {
    v: 1,
    alg: "ed25519",
    keyId: root.keyId,
    pubKey: root.pubKey,
    ownerUserId: OWNER_ID,
    ...(args.machineId ? { machineId: args.machineId } : {}),
    scope: args.scope,
    nonce,
    iat: args.nowMs,
    exp,
    payloadHash,
    sig: root.sign(signingInput),
  }
}

function signRevocationList(root: KeyPair, rev: number, nowMs: number): OwnerRevocationList {
  const expiresAt = nowMs + OWNER_REVOCATION_MAX_TTL_MS
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, {
    v: 1,
    ownerUserId: OWNER_ID,
    rev,
    revokedKeyIds: [],
    issuedAt: nowMs,
    expiresAt,
    issuerKeyId: root.keyId,
  })
  return {
    v: 1,
    ownerUserId: OWNER_ID,
    rev,
    revokedKeyIds: [],
    issuedAt: nowMs,
    expiresAt,
    issuerKeyId: root.keyId,
    issuerSig: root.sign(signingInput),
  }
}

function makeSignedSessionCookie(token: string, secret: string): string {
  const sig = crypto.createHmac("sha256", secret).update(token).digest("base64")
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeMemoryKv(): KVNamespace {
  const map = new Map<string, string>()
  return {
    get: async (key: string) => map.get(key) ?? null,
    put: async (key: string, value: string) => { map.set(key, value) },
    delete: async (key: string) => { map.delete(key) },
  } as unknown as KVNamespace
}

describe("Real wire roundtrip: Signer -> API/WS/D1/KV -> DaemonGateway (control-plane fixes)", () => {
  let sqlite: ReturnType<typeof createMigratedDb>["sqlite"]
  let db: Database
  let tmpDir: string
  let root: KeyPair
  let nowMs: number
  let store: OwnerTrustStore
  let gateway: DaemonGateway
  let wsCalls: Array<{ path: string; body: Record<string, unknown> | null }>
  let env: ReturnType<typeof makeApiEnv>
  let currentRevList: OwnerRevocationList

  const humanReq = (method: string, urlPath: string, body?: unknown) =>
    app.fetch(
      new Request(`https://alook.ai${urlPath}`, {
        method,
        headers: {
          Origin: "https://alook.ai",
          Cookie: `__Secure-${makeSignedSessionCookie(SESSION_TOKEN, SECRET)}`,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    )

  const daemonReq = (method: string, urlPath: string, body?: unknown) =>
    app.fetch(
      new Request(`https://alook.ai${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${DAEMON_TOKEN}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    )

  beforeEach(() => {
    ;({ sqlite, db } = createMigratedDb())
    harness.db = db
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-ctrl-rt-"))
    root = makeKeyPair()
    nowMs = Date.now()
    currentRevList = signRevocationList(root, 1, nowMs)

    store = new OwnerTrustStore({ daemonDir: tmpDir, machineId: MACHINE_ID, now: () => nowMs })
    expect(store.bootstrap({
      ownerUserId: OWNER_ID,
      ownerRootPubKey: root.pubKey,
      ownerHandle: "@gus#1813",
      revocationList: currentRevList,
      seedBotIds: [BOT_ID],
      seedBotProfiles: { [BOT_ID]: { name: "ExistingBot", description: "Bio", discriminator: "1234" } },
    }).ok).toBe(true)
    gateway = new DaemonGateway(store, { now: () => nowMs })

    const nowIso = new Date(nowMs).toISOString()
    sqlite.exec(
      "UPDATE product_plan_entitlement SET value_json='10' "
      + "WHERE entitlement_key IN ('bots.max','machines.max')",
    )
    sqlite.prepare(
      "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) "
      + "VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(OWNER_ID, "gus", "gus@example.com", 1, nowIso, nowIso, 0, null, "1813")
    sqlite.prepare(
      "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)",
    ).run("sess_rt", new Date(nowMs + 86_400_000).toISOString(), SESSION_TOKEN, nowIso, nowIso, OWNER_ID)
    sqlite.prepare(
      "INSERT INTO community_machine("
      + "id,user_id,display_name,hostname,platform,arch,available_runtimes,metadata,status,created_at,updated_at"
      + ") VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      MACHINE_ID,
      OWNER_ID,
      "Main Mac",
      "mac.local",
      "darwin",
      "arm64",
      JSON.stringify([
        {
          id: "claude",
          status: "healthy",
          reasoning: {
            updateMode: "live_next_turn",
            models: [{ id: "claude-sonnet-4-6", supportedReasoningEfforts: [] }],
          },
        },
      ]),
      JSON.stringify({ ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true } }),
      "online",
      nowIso,
      nowIso,
    )
    sqlite.prepare(
      "INSERT INTO community_machine("
      + "id,user_id,display_name,hostname,platform,arch,available_runtimes,metadata,status,created_at,updated_at"
      + ") VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      UNPINNED_MACHINE_ID,
      OWNER_ID,
      "Unpinned Mac",
      "mac2.local",
      "darwin",
      "arm64",
      JSON.stringify([{ id: "claude", status: "healthy" }]),
      JSON.stringify({ ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true } }),
      "online",
      nowIso,
      nowIso,
    )
    const credHash = crypto.createHash("sha256").update(DAEMON_TOKEN).digest("hex")
    sqlite.prepare(
      "INSERT INTO community_machine_credential(id,user_id,machine_id,credential_hash,do_name,created_at) "
      + "VALUES (?,?,?,?,?,?)",
    ).run("cred_rt", OWNER_ID, MACHINE_ID, credHash, credHash.slice(0, 32), nowIso)
    sqlite.prepare(
      "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) "
      + "VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(BOT_ID, "ExistingBot", `${BOT_ID}@bot.alook.invalid`, 1, nowIso, nowIso, 1, OWNER_ID, "1234")
    sqlite.prepare(
      "INSERT INTO community_bot_binding(user_id,machine_id,runtime,created_at) VALUES (?,?,?,?)",
    ).run(BOT_ID, MACHINE_ID, "claude", nowIso)
    sqlite.prepare(
      "INSERT INTO community_user_profile(user_id,about_me) VALUES (?,?)",
    ).run(BOT_ID, "Bio")

    wsCalls = []
    const kv = makeMemoryKv()
    const wsFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null
      wsCalls.push({ path: url.pathname, body })
      if (url.pathname.endsWith("/owner-security/inventory") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          inventory: {
            rootKeyId: root.keyId,
            rootPubKey: root.pubKey,
            primaryDeviceLabel: "Main Mac",
            revocationRev: currentRevList.rev,
            trustedDevices: [],
          },
          revocationList: currentRevList,
        })
      }
      if (url.pathname.endsWith("/owner-security/inventory") && init?.method === "PUT") {
        return Response.json({
          inventory: {
            rootKeyId: root.keyId,
            rootPubKey: root.pubKey,
            primaryDeviceLabel: "Main Mac",
            revocationRev: 2,
            trustedDevices: [],
          },
          revocationList: body?.revocationList ?? currentRevList,
          revocationAdvanced: true,
        })
      }
      if (url.pathname.endsWith("/forward-diagnostics-collect")) {
        return Response.json({ attempted: 1 })
      }
      return Response.json({ ok: true, allowed: true, sent: 1, unsupported: 0 })
    }
    env = makeApiEnv(SECRET, { wsFetch, overrides: { CACHE_KV: kv } })
  })

  afterEach(() => {
    harness.db = null
    sqlite.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it("Bug #1 roundtrip: mixed-case Gmail allow_sender passes API -> WS -> DaemonGateway", async () => {
    const createdWh = await queries.communityBotWebhook.createBotWebhook(db, {
      ownerUserId: OWNER_ID,
      botUserId: BOT_ID,
      name: "Work Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      tokenHash: "th_gm_rt",
      signingSecretEnc: null,
      config: {
        accessPolicy: "allowlist",
        allowedSenders: ["existing@example.com"],
        requireMentionInGroups: false,
        accountEmail: "me@example.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "allowed_senders",
      },
      outboundCredsEnc: null,
      eventFilter: null,
      payloadFilter: null,
      coalesce: null,
      instruction: "",
    })
    expect(createdWh.ok).toBe(true)
    if (!createdWh.ok) throw new Error("failed to create gmail webhook fixture")
    const triggerId = createdWh.webhook.id

    const rawSender = "  Alice@Example.COM "
    const normalizedSender = normalizeStrictEmailAddress(rawSender)!
    expect(normalizedSender).toBe("alice@example.com")
    const ownerAuth = signControlEnvelope(root, {
      scope: "im:policy",
      machineId: MACHINE_ID,
      nowMs,
      payload: {
        type: "im:config_sync",
        botId: BOT_ID,
        triggerId,
        provider: "gmail",
        action: "allow_sender",
        senderId: normalizedSender,
      },
    })

    const res = await humanReq("POST", `/api/community/bots/${BOT_ID}/webhooks/${triggerId}/allow-sender`, {
      senderId: rawSender,
      ownerAuth,
    })
    expect(res.status).toBe(200)
    const imCall = wsCalls.find((c) => c.body?.type === "im:config_sync")
    expect(imCall?.body).toBeDefined()
    const wsFrame = imCall!.body as unknown as HostCommand
    const verdict = gateway.gateWsCommand(wsFrame)
    expect(verdict).toMatchObject({ ok: true, mode: "enforced" })
  })

  it("Bug #2 roundtrip: CRL pushes only to enforced machines and unpinned daemon no-ops", async () => {
    const nextRev = signRevocationList(root, 2, nowMs + 1000)
    const invAuth = signControlEnvelope(root, {
      scope: "owner:inventory",
      nowMs: nowMs + 1000,
      payload: {
        type: "owner:inventory",
        ownerUserId: OWNER_ID,
        primaryDeviceLabel: "Main Mac",
        trustedDevices: [],
      },
    })
    const res = await humanReq("PUT", "/api/community/owner-security/inventory", {
      rootKeyId: root.keyId,
      rootPubKey: root.pubKey,
      primaryDeviceLabel: "Main Mac",
      revocationRev: 2,
      trustedDevices: [],
      revocationList: nextRev,
      ownerAuth: invAuth,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ pushedMachines: 1 })
    const crlCalls = wsCalls.filter((c) => c.path.endsWith("/forward-owner-revocation-list"))
    expect(crlCalls).toHaveLength(1)
    expect(crlCalls[0]!.path).toContain(MACHINE_ID)
    expect(crlCalls[0]!.path).not.toContain(UNPINNED_MACHINE_ID)

    const crlCmd: HostCommand = {
      type: "owner:revocation_list",
      revocationList: crlCalls[0]!.body!.revocationList as OwnerRevocationList,
    }
    expect(gateway.gateWsCommand(crlCmd)).toMatchObject({ ok: true, mode: "enforced" })

    const unpinnedDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-unpinned-rt-"))
    try {
      const rejects: unknown[] = []
      const unpinnedGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: unpinnedDir, machineId: UNPINNED_MACHINE_ID, now: () => nowMs }),
        { onTelemetry: (ev) => rejects.push(ev), now: () => nowMs },
      )
      expect(unpinnedGw.gateWsCommand(crlCmd)).toMatchObject({ ok: true, mode: "unpinned" })
      expect(rejects).toEqual([])
    } finally {
      fs.rmSync(unpinnedDir, { recursive: true, force: true })
    }
  })

  it("Bug #4 roundtrip: template, approval card, and reactivation proofs verify on pull sync", async () => {
    // 4a. Template / seedMemoryMd POST /bots -> D1 -> listBotsForMachine -> DaemonGateway.syncDurableBotProfile
    const templateBotId = "bot_template0000000001"
    const seedMemoryMd = "# Template Role\nAlways verify before shipping."
    const createAuth = signControlEnvelope(root, {
      scope: "bot:bind",
      machineId: MACHINE_ID,
      nowMs: nowMs + 1000,
      payload: {
        type: "bot:added",
        botId: templateBotId,
        name: "TemplateBot",
        description: "Seeded",
        seedMemoryMd,
      },
    })
    const createRes = await humanReq("POST", "/api/community/bots", {
      botId: templateBotId,
      name: "TemplateBot",
      description: "Seeded",
      machineId: MACHINE_ID,
      runtime: "claude",
      model: "claude-sonnet-4-6",
      memoryMd: seedMemoryMd,
      greet: false,
      ownerAuth: createAuth,
    })
    expect(createRes.status).toBe(201)

    // 4b. Bot Creation Approval Card -> D1 -> listBotsForMachine -> DaemonGateway.syncDurableBotProfile
    const submitted = await queries.communityBotCreation.submitCreationRequest(db, OWNER_ID, BOT_ID, {
      requestId: "req_rt_card",
      bots: [
        {
          name: "CardBot",
          description: "Via card",
          machineId: MACHINE_ID,
          backendId: "claude",
          model: "claude-sonnet-4-6",
          reason: "Need helper",
        },
      ],
    })
    const cardBotId = submitted.row.bots[0]!.itemId
    const cardAuth = signControlEnvelope(root, {
      scope: "bot:bind",
      machineId: MACHINE_ID,
      nowMs: nowMs + 2000,
      payload: {
        type: "bot:added",
        botId: cardBotId,
        name: "CardBot",
        description: "Via card",
      },
    })
    const cardRes = await humanReq("PATCH", `/api/community/bots/creation-requests/${submitted.row.id}`, {
      decision: "approve",
      ownerAuth: cardAuth,
    })
    expect(cardRes.status).toBe(200)

    // 4c. Bot deactivate + re-activate -> D1 -> listBotsForMachine -> DaemonGateway.syncDurableBotProfile
    expect((await humanReq("PATCH", `/api/community/bots/${BOT_ID}/active`, { active: false })).status).toBe(200)
    const reactAuth = signControlEnvelope(root, {
      scope: "bot:bind",
      machineId: MACHINE_ID,
      nowMs: nowMs + 3000,
      payload: {
        type: "bot:added",
        botId: BOT_ID,
        name: "ExistingBot",
        description: "Bio",
      },
    })
    expect((await humanReq("PATCH", `/api/community/bots/${BOT_ID}/active`, {
      active: true,
      ownerAuth: reactAuth,
    })).status).toBe(200)

    // Real pull sync on a fresh pinned daemon that missed all 3 live WS bot:added frames!
    const pullDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-pull-rt-"))
    try {
      const pullStore = new OwnerTrustStore({ daemonDir: pullDir, machineId: MACHINE_ID, now: () => nowMs + 4000 })
      expect(pullStore.bootstrap({
        ownerUserId: OWNER_ID,
        ownerRootPubKey: root.pubKey,
        ownerHandle: "@gus#1813",
        revocationList: currentRevList,
      }).ok).toBe(true)
      const pullGw = new DaemonGateway(pullStore, { now: () => nowMs + 4000 })

      const syncedRes = await daemonReq("GET", "/api/community/daemon/bots")
      expect(syncedRes.status).toBe(200)
      const { bots: syncedRows } = (await syncedRes.json()) as {
        bots: Array<{
          id: string
          name: string
          discriminator?: string
          description?: string
          seedMemoryMd?: string
          profileOwnerAuth?: unknown
        }>
      }
      for (const row of syncedRows) {
        expect(pullGw.syncDurableBotProfile(row)).toMatchObject({ kind: "applied", mode: "bot:added" })
      }
      const authorizedIds = pullGw.filterSyncedBots(syncedRows).map((b) => b.id)
      expect(authorizedIds).toEqual(expect.arrayContaining([templateBotId, cardBotId, BOT_ID]))

      // Negative invariant: tampering seedMemoryMd on pull sync fails hash verification
      const templateRow = syncedRows.find((r) => r.id === templateBotId)!
      const tamperDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-tamper-rt-"))
      try {
        const tamperStore = new OwnerTrustStore({
          daemonDir: tamperDir,
          machineId: MACHINE_ID,
          now: () => nowMs + 4000,
        })
        expect(tamperStore.bootstrap({
          ownerUserId: OWNER_ID,
          ownerRootPubKey: root.pubKey,
          ownerHandle: "@gus#1813",
          revocationList: currentRevList,
        }).ok).toBe(true)
        const tamperGw = new DaemonGateway(tamperStore, { now: () => nowMs + 4000 })
        expect(tamperGw.syncDurableBotProfile({ ...templateRow, seedMemoryMd: "# Tampered" }))
          .toMatchObject({ kind: "rejected", code: "OWNER_PAYLOAD_HASH_MISMATCH" })
      } finally {
        fs.rmSync(tamperDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(pullDir, { recursive: true, force: true })
    }
  })

  it("Bug #5 roundtrip: diagnostics POST -> CACHE_KV -> resync -> pinned DaemonGateway", async () => {
    const clientNonce = "diag_rt_nonce_123456"
    const diagAuth = signControlEnvelope(root, {
      scope: "diagnostics:collect",
      machineId: MACHINE_ID,
      nowMs,
      payload: { type: "diagnostics:collect", agentId: BOT_ID, clientNonce },
    })

    const createRes = await humanReq("POST", `/api/community/bots/${BOT_ID}/diagnostics`, {
      clientNonce,
      ownerAuth: diagAuth,
    })
    expect(createRes.status).toBe(202)

    wsCalls.length = 0
    const resyncRes = await daemonReq("POST", "/api/community/daemon/resync-diagnostics")
    expect(resyncRes.status).toBe(200)
    expect(await resyncRes.json()).toEqual({ pending: 1, attempted: 1, ambiguous: 0 })

    const diagCall = wsCalls.find((c) => c.path.endsWith("/forward-diagnostics-collect"))
    expect(diagCall?.body).toBeDefined()
    const wsCmd = { type: "diagnostics:collect", ...diagCall!.body } as unknown as HostCommand
    expect(gateway.gateWsCommand(wsCmd)).toMatchObject({ ok: true, mode: "enforced" })
  })

  it("Bug #6 roundtrip: valid punctuation schedule prompts pass while shell injections fail", () => {
    for (const name of ["Gus's Server", "Dev (Prod)", "R&D!"]) {
      expect(validateCommunityName(name)).toEqual({ ok: true })
    }
    const channelRef = "/Gus's Server#1234/R&D!"
    const botHandle = "@Dev (1)#1234"
    const eventId = "sch_rt_punct_1"
    gateway.recordAuthorizedSchedule(
      BOT_ID,
      eventId,
      {
        title: "Weekly Sync (Q&A!)",
        description: "Check R&D status",
        sourceMessageRef: `${channelRef}#42`,
        isRecurring: true,
      },
      true,
    )
    const prompt = buildScheduleEventPrompt({
      eventId,
      title: "Weekly Sync (Q&A!)",
      description: "Check R&D status",
      scheduledAtMs: nowMs,
      channelRef,
      seq: 42,
      channelType: "text",
      recurrence: { freq: "weekly", interval: 1, byWeekday: [1] },
      botHandle,
    })
    const baseConfig = makeRuntimeConfig({ runtime: "claude", agentName: "Dev (1)", agentHandle: botHandle })
    const verdict = gateway.gateWsCommand({
      type: "agent:event",
      agentId: BOT_ID,
      config: baseConfig,
      launchId: "schrun_rt_1",
      prompt,
      includeRecentContext: false,
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok && verdict.command.type === "agent:event") {
      expect(verdict.command.prompt.startsWith("[Scheduled Task — Execute Now]")).toBe(true)
    }

    // Shell expansion / breakout vectors remain hard-rejected even when generated via buildScheduleEventPrompt
    const badPrompt = buildScheduleEventPrompt({
      eventId,
      title: "Weekly Sync (Q&A!)",
      description: "Check R&D status",
      scheduledAtMs: nowMs,
      channelRef,
      seq: 42,
      channelType: "text",
      recurrence: { freq: "weekly", interval: 1, byWeekday: [1] },
      botHandle: "@$(id)#1234",
    })
    expect(gateway.gateWsCommand({
      type: "agent:event",
      agentId: BOT_ID,
      config: baseConfig,
      launchId: "schrun_rt_2",
      prompt: badPrompt,
      includeRecentContext: false,
    }).ok).toBe(false)
  })
})
