import {
  BUSINESS_SCHEMA_VERSION, OWNER_SECURITY_BLOCK_TTL_MS, OwnerSecurityBlockEventSchema,
  OwnerSecurityBlockFrameSchema, OwnerSecurityBlockRingStateSchema, SDK_WS_SESSION_PREFIX,
  WS_EVENTS, encodeCommunityBrowserEvent, mergeOwnerSecurityBlockRing, pruneOwnerSecurityBlockRing,
  readBoundedJsonRequest, type CommunityOwnerSecurityBlock, type CommunityOwnerSecurityBlocksCleared,
  type CommunityOwnerSecurityBlocksSnapshot, type OwnerSecurityBlockEvent, type OwnerSecurityBlockRingState,
} from "@alook/shared"
import {
  isWebSocketOpen, safeSendWebSocket, type CommunityMachineIdentity, type ConnectionState, type WsDurableContext,
} from "./internal"

const STORAGE_KEY = "owner_security_blocks_v1"
const AUTH_MACHINE_HEADER = "x-alook-authenticated-machine-id"
const MAX_INGEST_BYTES = 16 * 1024
const LIVE_INGEST_BACKDATE_WINDOW_MS = 60_000

export function isOwnerBrowserSocket(ws: WebSocket, ownerUserId: string): boolean {
  if (!isWebSocketOpen(ws)) return false
  const att = ws.deserializeAttachment() as ConnectionState | null | undefined
  return att?.type === "user"
    && att.authenticated
    && att.userId === ownerUserId
    && att.communityContract === BUSINESS_SCHEMA_VERSION
    && !att.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)
}

async function loadStoredBlocks(
  context: WsDurableContext,
  nowMs: number,
): Promise<{ items: OwnerSecurityBlockEvent[]; clearedBefore: number; dirty: boolean } | null> {
  const raw = await context.ctx.storage?.get<unknown>(STORAGE_KEY)
  if (raw === undefined || raw === null) return null
  const parsed = OwnerSecurityBlockRingStateSchema.safeParse(raw)
  if (!parsed.success) return { items: [], clearedBefore: 0, dirty: true }
  const items = pruneOwnerSecurityBlockRing(parsed.data.items, { nowMs, clearedBefore: parsed.data.clearedBefore })
  const expired = items.length === 0
    && parsed.data.clearedBefore > 0
    && nowMs - parsed.data.clearedBefore > OWNER_SECURITY_BLOCK_TTL_MS
  return {
    items,
    clearedBefore: expired ? 0 : parsed.data.clearedBefore,
    dirty: expired || items.length !== parsed.data.items.length,
  }
}

async function saveOrDeleteBlocks(context: WsDurableContext, state: OwnerSecurityBlockRingState): Promise<void> {
  if (state.items.length === 0 && state.clearedBefore === 0) {
    await context.ctx.storage?.delete?.(STORAGE_KEY).catch(() => {})
    return
  }
  await context.ctx.storage?.put?.(STORAGE_KEY, state)
}

function broadcastToOwnerBrowsers(
  context: WsDurableContext,
  ownerUserId: string,
  event: CommunityOwnerSecurityBlock | CommunityOwnerSecurityBlocksCleared,
): number {
  const encoded = encodeCommunityBrowserEvent(event)
  if (!encoded.ok) return 0
  let sent = 0
  for (const ws of context.ctx.getWebSockets()) {
    if (isOwnerBrowserSocket(ws, ownerUserId) && safeSendWebSocket(ws, encoded.body)) sent += 1
  }
  return sent
}

function encodeSnapshotBody(items: readonly OwnerSecurityBlockEvent[], clearedBefore: number): string | null {
  for (let len = items.length; len >= 0; len = len === 0 ? -1 : Math.floor(len / 2)) {
    const ev: CommunityOwnerSecurityBlocksSnapshot = {
      type: WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT,
      items: items.slice(0, len),
      ...(clearedBefore > 0 ? { clearedBefore } : {}),
    }
    const encoded = encodeCommunityBrowserEvent(ev)
    if (encoded.ok) return encoded.body
    if (encoded.reason !== "oversized") return null
  }
  return null
}

/** Machine DO handler: validates frame, rejects machineId spoofing, forwards to owner User DO. */
export async function handleOwnerSecurityBlockFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<void> {
  const valid = OwnerSecurityBlockFrameSchema.safeParse(parsed)
  if (!valid.success || valid.data.item.machineId !== identity.machineId) {
    context.log.warn("owner_security_block_frame_rejected", { machineId: identity.machineId })
    return
  }
  try {
    const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName(`user:${identity.userId}`))
    const res = await stub.fetch(new Request("http://internal/internal/owner-security/blocks/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-alook-owner-user-id": identity.userId,
        [AUTH_MACHINE_HEADER]: identity.machineId,
      },
      body: JSON.stringify({ item: valid.data.item }),
    }))
    await res.body?.cancel().catch(() => {})
  } catch (err) {
    context.log.warn("owner_security_block_forward_failed", { machineId: identity.machineId, err: String(err) })
  }
}

/** User DO auth_ok hook: pushes snapshot ONLY when non-empty or unexpired clearedBefore > 0. */
export async function sendOwnerSecurityBlocksSnapshot(
  context: WsDurableContext,
  ws: WebSocket,
  ownerUserId: string,
): Promise<void> {
  if (!isOwnerBrowserSocket(ws, ownerUserId)) return
  const loaded = await loadStoredBlocks(context, Date.now())
  if (!loaded) return
  if (loaded.dirty) {
    await saveOrDeleteBlocks(context, { items: loaded.items, clearedBefore: loaded.clearedBefore }).catch(() => {})
  }
  if ((loaded.items.length === 0 && loaded.clearedBefore === 0) || !isWebSocketOpen(ws)) return
  const body = encodeSnapshotBody(loaded.items, loaded.clearedBefore)
  if (body) safeSendWebSocket(ws, body)
}

/** User DO internal endpoints for machine ingest and owner clear. */
export async function handleOwnerSecurityBlocksInternalFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const isIngest = url.pathname === "/internal/owner-security/blocks/ingest"
  const isClear = url.pathname === "/internal/owner-security/blocks/clear"
  if (!isIngest && !isClear) return null
  if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 })
  const ownerUserId = request.headers.get("x-alook-owner-user-id")?.trim() || ""
  if (!ownerUserId) return Response.json({ error: "missing owner user id" }, { status: 400 })

  if (isClear) {
    const now = Date.now()
    const current = (await loadStoredBlocks(context, now)) ?? { items: [], clearedBefore: 0, dirty: false }
    const clearedBefore = Math.max(current.clearedBefore, now)
    await saveOrDeleteBlocks(context, { items: [], clearedBefore })
    const sent = broadcastToOwnerBrowsers(context, ownerUserId, {
      type: WS_EVENTS.OWNER_SECURITY_BLOCKS_CLEARED,
      clearedBefore,
    })
    return Response.json({ clearedBefore, sent })
  }

  const authMachineId = request.headers.get(AUTH_MACHINE_HEADER)?.trim() || ""
  if (!authMachineId) return Response.json({ error: "missing authenticated machine id" }, { status: 403 })
  const read = await readBoundedJsonRequest(request, MAX_INGEST_BYTES)
  if (!read.ok) return Response.json({ error: "invalid JSON" }, { status: read.reason === "oversized" ? 413 : 400 })
  const parsed = OwnerSecurityBlockEventSchema.safeParse(
    read.value && typeof read.value === "object" ? (read.value as { item?: unknown }).item : undefined,
  )
  if (!parsed.success) return Response.json({ error: "invalid owner security block event" }, { status: 400 })
  if (parsed.data.machineId !== authMachineId) return Response.json({ error: "machineId mismatch" }, { status: 403 })

  // Keep zero non-storage awaits between loadStoredBlocks and saveOrDeleteBlocks (DO input-gate atomicity).
  const now = Date.now()
  const current = (await loadStoredBlocks(context, now)) ?? { items: [], clearedBefore: 0, dirty: false }
  const clamped: OwnerSecurityBlockEvent = {
    ...parsed.data,
    occurredAt: Math.min(now, Math.max(parsed.data.occurredAt, now - LIVE_INGEST_BACKDATE_WINDOW_MS)),
  }
  const merged = mergeOwnerSecurityBlockRing(current.items, clamped, {
    nowMs: now,
    clearedBefore: current.clearedBefore,
  })
  if (merged.changed || current.dirty) {
    await saveOrDeleteBlocks(context, { items: merged.items, clearedBefore: current.clearedBefore })
  }
  const sent = merged.changed && merged.mergedItem
    ? broadcastToOwnerBrowsers(context, ownerUserId, { type: WS_EVENTS.OWNER_SECURITY_BLOCK, item: merged.mergedItem })
    : 0
  return Response.json({ ok: true, stored: merged.changed, sent })
}
