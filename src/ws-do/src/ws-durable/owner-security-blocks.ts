import {
  BUSINESS_SCHEMA_VERSION,
  OWNER_SECURITY_BLOCK_MAX_FUTURE_SKEW_MS,
  OwnerSecurityBlockEventSchema,
  OwnerSecurityBlockFrameSchema,
  OwnerSecurityBlockRingStateSchema,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  encodeCommunityBrowserEvent,
  mergeOwnerSecurityBlockRing,
  pruneOwnerSecurityBlockRing,
  readBoundedJsonRequest,
  type CommunityOwnerSecurityBlock,
  type CommunityOwnerSecurityBlocksCleared,
  type CommunityOwnerSecurityBlocksSnapshot,
  type OwnerSecurityBlockEvent,
  type OwnerSecurityBlockRingState,
} from "@alook/shared"
import {
  isWebSocketOpen,
  safeSendWebSocket,
  type CommunityMachineIdentity,
  type ConnectionState,
  type WsDurableContext,
} from "./internal"

export const OWNER_SECURITY_BLOCKS_STORAGE_KEY = "owner_security_blocks_v1"
export const AUTHENTICATED_MACHINE_ID_HEADER = "x-alook-authenticated-machine-id"
const MAX_INGEST_BODY_BYTES = 16 * 1024

interface LoadedBlocksState extends OwnerSecurityBlockRingState {
  hadExpired: boolean
}

async function loadStoredBlocks(
  context: WsDurableContext,
  nowMs: number,
): Promise<LoadedBlocksState | null> {
  const storage = context.ctx.storage
  if (!storage?.get) return null
  const raw = await storage.get<unknown>(OWNER_SECURITY_BLOCKS_STORAGE_KEY)
  if (raw === undefined || raw === null) return null
  const parsed = OwnerSecurityBlockRingStateSchema.safeParse(raw)
  if (!parsed.success) {
    return { items: [], clearedBefore: 0, hadExpired: true }
  }
  const pruned = pruneOwnerSecurityBlockRing(parsed.data.items, {
    nowMs,
    clearedBefore: parsed.data.clearedBefore,
  })
  return {
    items: pruned,
    clearedBefore: parsed.data.clearedBefore,
    hadExpired: pruned.length !== parsed.data.items.length,
  }
}

function broadcastOwnerSecurityEvent(
  context: WsDurableContext,
  ownerUserId: string,
  event: CommunityOwnerSecurityBlock | CommunityOwnerSecurityBlocksCleared,
): number {
  const encoded = encodeCommunityBrowserEvent(event)
  if (!encoded.ok) {
    context.log.warn("owner_security_block_encode_failed", {
      ownerUserId,
      type: event.type,
      reason: encoded.reason,
    })
    return 0
  }
  let sent = 0
  for (const ws of context.ctx.getWebSockets()) {
    if (!isWebSocketOpen(ws)) continue
    const attachment = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (
      attachment?.type !== "user"
      || !attachment.authenticated
      || attachment.userId !== ownerUserId
      || attachment.communityContract !== BUSINESS_SCHEMA_VERSION
    ) {
      continue
    }
    if (attachment.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) continue
    if (safeSendWebSocket(ws, encoded.body)) sent += 1
  }
  return sent
}

function encodeSnapshotFittingBudget(
  items: readonly OwnerSecurityBlockEvent[],
  clearedBefore: number,
): string | null {
  let sliceLen = items.length
  while (sliceLen >= 0) {
    const event: CommunityOwnerSecurityBlocksSnapshot = {
      type: WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT,
      items: items.slice(0, sliceLen),
      ...(clearedBefore > 0 ? { clearedBefore } : {}),
    }
    const encoded = encodeCommunityBrowserEvent(event)
    if (encoded.ok) return encoded.body
    if (encoded.reason !== "oversized" || sliceLen === 0) return null
    sliceLen = Math.floor(sliceLen / 2)
  }
  return null
}

/** Machine DO handler: validates frame, rejects cross-machine spoofing, and forwards to owner User DO. */
export async function handleOwnerSecurityBlockFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<void> {
  const valid = OwnerSecurityBlockFrameSchema.safeParse(parsed)
  if (!valid.success) {
    context.log.warn("owner_security_block_frame_invalid", { machineId: identity.machineId })
    return
  }
  const { item } = valid.data
  if (item.machineId !== identity.machineId) {
    context.log.warn("owner_security_block_machine_spoof_rejected", {
      authenticatedMachineId: identity.machineId,
      claimedMachineId: item.machineId,
    })
    return
  }
  try {
    const userStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(`user:${identity.userId}`))
    await userStub.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": identity.userId,
          [AUTHENTICATED_MACHINE_ID_HEADER]: identity.machineId,
        },
        body: JSON.stringify({ item }),
      }),
    )
  } catch (err) {
    context.log.warn("owner_security_block_forward_failed", {
      machineId: identity.machineId,
      err: String(err),
    })
  }
}

/** User DO auth_ok hook: pushes snapshot ONLY when non-empty or clearedBefore > 0 (zero cost when empty). */
export async function sendOwnerSecurityBlocksSnapshot(
  context: WsDurableContext,
  ws: WebSocket,
  ownerUserId: string,
): Promise<void> {
  if (!isWebSocketOpen(ws)) return
  const attachment = ws.deserializeAttachment() as ConnectionState | null | undefined
  if (
    attachment?.type !== "user"
    || !attachment.authenticated
    || attachment.userId !== ownerUserId
    || attachment.communityContract !== BUSINESS_SCHEMA_VERSION
    || attachment.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)
  ) {
    return
  }

  const loaded = await loadStoredBlocks(context, Date.now())
  if (!loaded) return
  if (loaded.items.length === 0 && loaded.clearedBefore === 0) {
    if (loaded.hadExpired && context.ctx.storage?.delete) {
      await context.ctx.storage.delete(OWNER_SECURITY_BLOCKS_STORAGE_KEY).catch(() => {})
    }
    return
  }
  if (loaded.hadExpired && context.ctx.storage?.put) {
    await context.ctx.storage
      .put(OWNER_SECURITY_BLOCKS_STORAGE_KEY, {
        items: loaded.items,
        clearedBefore: loaded.clearedBefore,
      } satisfies OwnerSecurityBlockRingState)
      .catch(() => {})
  }
  if (!isWebSocketOpen(ws)) return
  const body = encodeSnapshotFittingBudget(loaded.items, loaded.clearedBefore)
  if (body) safeSendWebSocket(ws, body)
}

/** User DO internal HTTP endpoints for machine ingest and owner clear. */
export async function handleOwnerSecurityBlocksInternalFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const isIngest = url.pathname === "/internal/owner-security/blocks/ingest"
  const isClear =
    url.pathname === "/internal/owner-security/blocks/clear"
    || url.pathname === "/owner-security/blocks/clear"
  if (!isIngest && !isClear) return null
  if (request.method !== "POST") {
    return Response.json({ error: "method not allowed" }, { status: 405 })
  }

  const ownerUserId = request.headers.get("x-alook-owner-user-id")?.trim() || ""
  if (!ownerUserId) {
    return Response.json({ error: "missing owner user id" }, { status: 400 })
  }

  if (isIngest) {
    const authMachineId = request.headers.get(AUTHENTICATED_MACHINE_ID_HEADER)?.trim() || ""
    if (!authMachineId) {
      return Response.json({ error: "missing authenticated machine id" }, { status: 403 })
    }
    const read = await readBoundedJsonRequest(request, MAX_INGEST_BODY_BYTES)
    if (!read.ok) {
      return Response.json(
        { error: "invalid JSON" },
        { status: read.reason === "oversized" ? 413 : 400 },
      )
    }
    const rawItem = read.value && typeof read.value === "object"
      ? (read.value as { item?: unknown }).item
      : undefined
    const parsed = OwnerSecurityBlockEventSchema.safeParse(rawItem)
    if (!parsed.success) {
      return Response.json({ error: "invalid owner security block event" }, { status: 400 })
    }
    if (parsed.data.machineId !== authMachineId) {
      return Response.json({ error: "machineId mismatch" }, { status: 403 })
    }

    const now = Date.now()
    const item = parsed.data.occurredAt > now + OWNER_SECURITY_BLOCK_MAX_FUTURE_SKEW_MS
      ? { ...parsed.data, occurredAt: now }
      : parsed.data

    const current = (await loadStoredBlocks(context, now)) ?? {
      items: [],
      clearedBefore: 0,
      hadExpired: false,
    }
    const merged = mergeOwnerSecurityBlockRing(current.items, item, {
      nowMs: now,
      clearedBefore: current.clearedBefore,
    })

    if (merged.changed || current.hadExpired) {
      await context.ctx.storage.put(OWNER_SECURITY_BLOCKS_STORAGE_KEY, {
        items: merged.items,
        clearedBefore: current.clearedBefore,
      } satisfies OwnerSecurityBlockRingState)
    }
    let sent = 0
    if (merged.changed && merged.mergedItem) {
      sent = broadcastOwnerSecurityEvent(context, ownerUserId, {
        type: WS_EVENTS.OWNER_SECURITY_BLOCK,
        item: merged.mergedItem,
      })
    }
    return Response.json({ ok: true, stored: merged.changed, sent })
  }

  const now = Date.now()
  const current = (await loadStoredBlocks(context, now)) ?? {
    items: [],
    clearedBefore: 0,
    hadExpired: false,
  }
  const clearedBefore = Math.max(current.clearedBefore, now)
  await context.ctx.storage.put(OWNER_SECURITY_BLOCKS_STORAGE_KEY, {
    items: [],
    clearedBefore,
  } satisfies OwnerSecurityBlockRingState)
  const sent = broadcastOwnerSecurityEvent(context, ownerUserId, {
    type: WS_EVENTS.OWNER_SECURITY_BLOCKS_CLEARED,
    clearedBefore,
  })
  return Response.json({ clearedBefore, sent })
}
