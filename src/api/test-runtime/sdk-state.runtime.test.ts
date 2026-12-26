/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import {
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
  encodeValidatedCommunityBrowserEvent,
  verifySdkWsTicket,
} from "@alook/shared"
import { AlookApiError, createAlookClient, type AlookStreamSocketLike } from "../../sdk/src/index"
import { createRuntimeHuman, getRuntimeWorker, insertRuntimeMachine } from "./helpers"

const runtimeEnv = env as unknown as {
  DB: D1Database
  BETTER_AUTH_SECRET: string
  ALOOK_INTERNAL_TOKEN: string
}

const worker = getRuntimeWorker(exports)
const C = COMMUNITY_CONTRACT_VERSION

class RuntimeFakeSocket implements AlookStreamSocketLike {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static instances: RuntimeFakeSocket[] = []
  readyState = RuntimeFakeSocket.CONNECTING
  sent: string[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: { code?: number; reason?: string }) => void) | null = null
  constructor(public readonly url: string) { RuntimeFakeSocket.instances.push(this) }
  send(data: string) { this.sent.push(data) }
  close() { this.readyState = 3 }
  emitAuthOk() {
    this.readyState = RuntimeFakeSocket.OPEN
    this.onopen?.({})
    this.onmessage?.({ data: JSON.stringify({ type: "auth.ok", communityContract: C }) })
  }
  emitRaw(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) }) }
  emitClose(code = 1006) {
    this.readyState = 3
    this.onclose?.({ code, reason: "" })
  }
}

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

async function applyOfflineMutations(ctx: Awaited<ReturnType<typeof seedOwnerWorkspace>>) {
  const msgRes = await postJson(`/api/community/channels/${ctx.channelId}/messages`, ctx.friend.headers(), {
    content: "missed while disconnected",
  })
  expect(msgRes.status).toBe(201)
  const patchRes = await worker.fetch(
    new Request(`https://alook.ai/api/community/servers/${ctx.serverId}`, {
      method: "PATCH",
      headers: ctx.owner.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "SdkHQ-Renamed" }),
    }),
  )
  expect(patchRes.status).toBe(200)
}

async function waitUntil(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe("headless @alook/sdk/state E2E with real aac_* auth", () => {
  it("hydrates Owner view via sdk.read and applies real WS batch + ticket", async () => {
    RuntimeFakeSocket.instances = []
    const ctx = await seedOwnerWorkspace()
    const client = createAlookClient({ baseUrl: "https://alook.ai", token: ctx.readOnlyToken, fetch: workerFetch })
    const state = client.createState({
      stream: { WebSocket: RuntimeFakeSocket, reconnectInitMs: 10, reconnectMaxMs: 20 },
    })

    const snap = await state.start()
    expect(snap.me?.id).toBe(ctx.owner.user.id)
    expect(snap.servers[ctx.serverId]?.name).toBe("SdkHQ")
    expect(snap.machines[ctx.machineId]?.displayName).toBe("OwnerMac")
    expect(snap.bots[ctx.botId]?.name).toBe(ctx.botName)
    expect(snap.marks.some((m) => m.messageId === ctx.firstMsgId)).toBe(true)

    await state.loadChannel(ctx.channelId)
    await state.loadMembers(ctx.serverId)
    await flush()

    const ws1 = RuntimeFakeSocket.instances[0]!
    ws1.emitAuthOk()
    const authFrame = JSON.parse(ws1.sent[0]!) as { token: string }
    const ticket = await verifySdkWsTicket(authFrame.token, runtimeEnv.ALOOK_INTERNAL_TOKEN)
    expect(ticket?.userId).toBe(ctx.owner.user.id)

    const live = encodeValidatedCommunityBrowserEvent({
      type: "community:machine.status",
      machineId: ctx.machineId,
      status: "offline",
      lastSeenAt: "2026-06-01T00:00:00.000Z",
    })
    if (live.ok) ws1.emitRaw({ type: communityBrowserEventBatchType(C), events: [live.envelope] })
    await flush()
    expect(state.getSnapshot().machines[ctx.machineId]?.status).toBe("offline")
    state.close()
  })

  it("resyncs missed server mutations automatically on reconnect", async () => {
    RuntimeFakeSocket.instances = []
    const ctx = await seedOwnerWorkspace()
    const client = createAlookClient({ baseUrl: "https://alook.ai", token: ctx.readOnlyToken, fetch: workerFetch })
    const state = client.createState({
      stream: { WebSocket: RuntimeFakeSocket, reconnectInitMs: 10, reconnectMaxMs: 20 },
    })

    await state.start()
    await state.loadChannel(ctx.channelId)
    await flush()
    const ws1 = RuntimeFakeSocket.instances[0]!
    ws1.emitAuthOk()
    ws1.emitClose(1006)

    await applyOfflineMutations(ctx)
    await waitUntil(() => RuntimeFakeSocket.instances.length >= 2)
    RuntimeFakeSocket.instances[1]!.emitAuthOk()
    await waitUntil(
      () => state.getSnapshot().servers[ctx.serverId]?.name === "SdkHQ-Renamed"
        && (state.getSnapshot().messagesByChannel[ctx.channelId]?.messages.length ?? 0) === 2,
    )

    expect(state.getSnapshot().messagesByChannel[ctx.channelId]?.messages.map((m) => m.content)).toEqual([
      "initial hello from friend",
      "missed while disconnected",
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
