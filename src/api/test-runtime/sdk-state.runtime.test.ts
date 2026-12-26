/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import {
  COMMUNITY_CONTRACT_VERSION,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatch,
  prepareValidatedCommunityDeliveryEvents,
  verifySdkWsTicket,
  type CommunityWsEvent,
} from "@alook/shared"
import { AlookApiError, createAlookClient } from "../../sdk/src/index"
import { FakeSocket } from "../../sdk/src/domain-test-helpers"
import { createRuntimeHuman, getRuntimeWorker, insertRuntimeMachine } from "./helpers"

const runtimeEnv = env as unknown as {
  DB: D1Database
  BETTER_AUTH_SECRET: string
  ALOOK_INTERNAL_TOKEN: string
}

const worker = getRuntimeWorker(exports)
const C = COMMUNITY_CONTRACT_VERSION

const flush = async () => {
  for (let i = 0; i < 24; i += 1) await Promise.resolve()
}

const workerFetch: typeof fetch = (input, init) =>
  worker.fetch(input instanceof Request ? input : new Request(String(input), init))

async function postJson(path: string, headers: Record<string, string>, body?: unknown) {
  return worker.fetch(
    new Request(`https://alook.ai${path}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  )
}

async function emitRealBatch(ws: FakeSocket, opSeed: string, events: CommunityWsEvent[]) {
  const prep = await prepareValidatedCommunityDeliveryEvents(events, C)
  expect(prep.ok).toBe(true)
  if (!prep.ok) return
  const encoded = await encodeCommunityBrowserEventBatch({
    operationId: await deriveCommunityDeliveryOperationId(opSeed),
    operationDigest: prep.prepared.digest,
    events,
    contract: C,
  })
  expect(encoded.ok).toBe(true)
  if (encoded.ok) ws.emitMessage(encoded.body)
}

async function openSdkState(token: string) {
  FakeSocket.instances = []
  const client = createAlookClient({ baseUrl: "https://alook.ai", token, fetch: workerFetch })
  const state = client.createState({ stream: { WebSocket: FakeSocket, reconnectInitMs: 10, reconnectMaxMs: 20 } })
  const snap = await state.start()
  return { state, snap }
}

const sendJson = (method: "PUT" | "PATCH", path: string, headers: Record<string, string>, body: unknown) =>
  worker.fetch(new Request(`https://alook.ai${path}`, {
    method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }))

async function seedOwnerWorkspace() {
  const owner = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
    name: "SdkOwner", tokenPrefix: "rt_sdk_owner",
  })
  const friend = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
    name: "SdkFriend", tokenPrefix: "rt_sdk_friend",
  })

  const { server } = (await (await postJson("/api/community/servers", owner.headers(), { name: "SdkHQ" })).json()) as {
    server: { id: string }
  }
  const { invite } = (
    await (await postJson(`/api/community/servers/${server.id}/invites`, owner.headers(), {})).json()
  ) as { invite: { token: string } }
  await postJson(`/api/community/invites/${invite.token}/join`, friend.headers())

  const chRes = await worker.fetch(
    new Request(`https://alook.ai/api/community/servers/${server.id}/channels`, { headers: owner.headers() }),
  )
  const channelId = ((await chRes.json()) as { channels: Array<{ id: string }> }).channels[0]!.id
  const posted = (await (await postJson(`/api/community/channels/${channelId}/messages`, friend.headers(), {
    content: "initial hello from friend",
  })).json()) as { message: { id: string } }

  await worker.fetch(new Request(`https://alook.ai/api/community/messages/${posted.message.id}/marks`, {
    method: "PUT",
    headers: owner.headers({ "Content-Type": "application/json" }),
    body: JSON.stringify({ channelId }),
  }))

  const machineId = await insertRuntimeMachine(runtimeEnv.DB, {
    userId: owner.user.id, displayName: "OwnerMac", hostname: "owner-mac.local",
    availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
  })
  const botName = `SdkBot-${Math.floor(1000 + Math.random() * 8999)}`
  const botRes = await postJson("/api/community/bots", owner.headers(), {
    name: botName, description: "SDK runtime bot", machineId,
    runtime: "claude", model: "claude-sonnet-4-6", greet: false,
  })
  expect(botRes.status).toBe(201)
  const { bot } = (await botRes.json()) as { bot: { id: string } }

  const codeRes = await postJson("/api/community/automation/access-codes", owner.headers(), {
    name: "ReadOnlySdk", permissions: [{ permission: "sdk.read", limit: 1000, period: "day" }],
  })
  expect(codeRes.status).toBe(201)
  const { secret: readOnlyToken } = (await codeRes.json()) as { secret: string }
  return {
    owner, friend, serverId: server.id, channelId,
    firstMsgId: posted.message.id, machineId, botId: bot.id, botName, readOnlyToken,
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
}

describe("headless @alook/sdk/state E2E with real aac_* auth", () => {
  it("hydrates Owner view and loads channel messages + server members with aac_*", async () => {
    const ctx = await seedOwnerWorkspace()
    const { state, snap } = await openSdkState(ctx.readOnlyToken)
    expect(snap.me?.id).toBe(ctx.owner.user.id)
    expect(snap.servers[ctx.serverId]?.name).toBe("SdkHQ")
    expect(snap.machines[ctx.machineId]?.displayName).toBe("OwnerMac")
    expect(snap.bots[ctx.botId]?.name).toBe(ctx.botName)
    expect(snap.marks.some((m) => m.messageId === ctx.firstMsgId)).toBe(true)

    await state.loadChannel(ctx.channelId)
    await state.loadMembers(ctx.serverId)
    expect(state.getSnapshot().membersByServer[ctx.serverId]?.length).toBeGreaterThanOrEqual(2)
    state.close()
  })

  it("verifies wst1 ticket and reduces real cryptographically encoded WS batches", async () => {
    const ctx = await seedOwnerWorkspace()
    const { state } = await openSdkState(ctx.readOnlyToken)
    await state.loadChannel(ctx.channelId)
    await flush()

    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()
    const authFrame = JSON.parse(ws1.sent[0]!) as { token: string }
    expect((await verifySdkWsTicket(authFrame.token, runtimeEnv.ALOOK_INTERNAL_TOKEN))?.userId).toBe(ctx.owner.user.id)

    await emitRealBatch(ws1, "op_live_1", [
      {
        type: "community:machine.status", machineId: ctx.machineId,
        status: "offline", lastSeenAt: "2026-06-01T00:00:00.000Z",
      },
      {
        type: "community:reaction.add", channelId: ctx.channelId,
        messageId: ctx.firstMsgId, userId: ctx.friend.user.id, emoji: "🔥",
      },
      {
        type: "community:unread.bump", userId: ctx.owner.user.id,
        channelId: ctx.channelId, serverId: ctx.serverId, isMention: true,
      },
      {
        type: "community:mention.create", userId: ctx.owner.user.id,
        messageId: ctx.firstMsgId, channelId: ctx.channelId, authorName: "SdkFriend",
      },
    ])
    await flush()
    expect(state.getSnapshot().machines[ctx.machineId]?.status).toBe("offline")
    expect(state.getSnapshot().messagesByChannel[ctx.channelId]?.messages[0]?.reactions?.[0]?.count).toBe(1)
    expect(state.getSnapshot().unreadByChannel[ctx.channelId]?.mentionCount).toBe(1)
    state.close()
  })

  it("clears unreads on read_state.advanced and resyncs missed mutations on reconnect", async () => {
    const ctx = await seedOwnerWorkspace()
    const { state } = await openSdkState(ctx.readOnlyToken)
    await state.loadChannel(ctx.channelId)
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()

    await sendJson("PUT", `/api/community/channels/${ctx.channelId}/read`, ctx.owner.headers(), {
      lastReadMessageId: ctx.firstMsgId,
    })
    await emitRealBatch(ws1, "op_read_1", [{ type: "community:read_state.advanced", revision: 99, inboxChanged: true }])
    await waitUntil(() => !state.getSnapshot().unreadByChannel[ctx.channelId]?.unread)

    ws1.emitClose(1006)
    await postJson(`/api/community/channels/${ctx.channelId}/messages`, ctx.friend.headers(), {
      content: "missed while disconnected",
    })
    await sendJson("PATCH", `/api/community/servers/${ctx.serverId}`, ctx.owner.headers(), { name: "SdkHQ-Renamed" })
    await waitUntil(() => FakeSocket.instances.length >= 2)
    FakeSocket.instances[1]!.emitAuthOk()
    await waitUntil(
      () => state.getSnapshot().servers[ctx.serverId]?.name === "SdkHQ-Renamed"
        && (state.getSnapshot().messagesByChannel[ctx.channelId]?.messages.length ?? 0) === 2,
    )
    expect(state.getSnapshot().messagesByChannel[ctx.channelId]?.messages.map((m) => m.content)).toEqual([
      "initial hello from friend", "missed while disconnected",
    ])
    state.close()
  })

  it("rejects write attempts with HTTP 403 for a read-only sdk.read aac_* token", async () => {
    const ctx = await seedOwnerWorkspace()
    const client = createAlookClient({ baseUrl: "https://alook.ai", token: ctx.readOnlyToken, fetch: workerFetch })
    await expect(client.messages.send(ctx.channelId, { content: "blocked" })).rejects.toSatisfy(
      (err: unknown) => err instanceof AlookApiError && err.status === 403,
    )
    await expect(client.servers.create({ name: "blocked" })).rejects.toSatisfy(
      (err: unknown) => err instanceof AlookApiError && err.status === 403,
    )
  })
})
