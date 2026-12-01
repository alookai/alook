import {
  AGENT_WAKE_BATCH_BODY_MAX_BYTES,
  AGENT_WAKE_BATCH_MAX_COMMANDS,
  parseAttemptedCountReceipt,
  queries,
  withD1Retry,
} from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"
import { settleInBatches } from "../settle-in-batches"

const MACHINE_DO_FANOUT_CONCURRENCY = 6

function parseAgentWakeBatchBody(value: unknown): unknown[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== "commands")) return null
  if (!Array.isArray(record.commands)) return null
  if (record.commands.length === 0 || record.commands.length > AGENT_WAKE_BATCH_MAX_COMMANDS) return null
  for (const command of record.commands) {
    if (
      typeof command !== "object"
      || command === null
      || Array.isArray(command)
      || (command as { type?: unknown }).type !== "agent:wake"
    ) {
      return null
    }
  }
  return record.commands
}

export async function handleMachinePush({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  // POST /community-machine/by-id/<machineId>/push — push a HostCommand to
  // the daemon connection for this machine. Bot state frames are best-effort;
  // callers of direct agent events inspect the returned real socket count.
  const pushToMachine = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/push$/)
  if (!pushToMachine || request.method !== "POST") return null

  const machineId = decodePathSegment(pushToMachine[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const reqLog = log.child({ traceId, machineId })
  reqLog.debug("pushing bot event to machine")

  let doNames: string[] = []
  try {
    const shared = await import("@alook/shared")
    const db = shared.createDb((env as unknown as { DB: D1Database }).DB)
    doNames = await queries.communityMachine.getActiveDoNamesForMachine(db, machineId)
  } catch {
    // If we can't reach D1 to resolve, silently drop — the daemon's
    // reconnect warmup will re-sync authoritative state.
    return Response.json({ sent: 0 })
  }
  if (doNames.length === 0) {
    return Response.json({ sent: 0 })
  }
  const bodyText = await request.text()
  const results = await settleInBatches(
    doNames,
    async (dn) => {
      const doId = env.WS_DO.idFromName("community-machine:" + dn)
      const stub = env.WS_DO.get(doId)
      const res = await stub.fetch(
        new Request("http://internal/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyText,
        }),
      )
      if (!res.ok) return 0
      const receipt = await res.json() as { sent?: unknown }
      if (
        typeof receipt.sent === "number"
        && Number.isSafeInteger(receipt.sent)
        && receipt.sent >= 0
      ) return receipt.sent
      return 0
    },
    MACHINE_DO_FANOUT_CONCURRENCY,
  )
  let delivered = 0
  for (const result of results) {
    if (result.status === "fulfilled") delivered += result.value
  }
  return Response.json({ sent: delivered })
}

export async function handleMachineWake({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  // POST /community-machine/by-id/<machineId>/forward-agent-wake — sibling
  // of the `/push` route above, for the minimal-wake-queue-unread-notice
  // wake path. Forwards an already-built `HostCommand` (`agent:wake`)
  // verbatim to every live DO for this machine's active credential(s),
  // then aggregates each DO's rolling `{ attempted: N, sent: N }` receipt.
  // A successful socket write is only an attempt; daemon `agent_wake_ack`
  // is the receipt and unread D1 state remains the reconnect truth.
  const forwardAgentWake = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/forward-agent-wake$/)
  if (!forwardAgentWake || request.method !== "POST") return null

  const machineId = decodePathSegment(forwardAgentWake[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const reqLog = log.child({ traceId, machineId })
  reqLog.debug("forwarding agent:wake to machine")

  let doNames: string[] = []
  try {
    const shared = await import("@alook/shared")
    const db = shared.createDb((env as unknown as { DB: D1Database }).DB)
    doNames = await withD1Retry(
      () => queries.communityMachine.getActiveDoNamesForMachine(db, machineId),
      { route: "ws-do:agent-wake-machine-resolution" },
    )
  } catch (err) {
    reqLog.error("failed to resolve machine doNames for agent wake", { err })
    return Response.json({ error: "failed to resolve machine" }, { status: 503 })
  }
  if (doNames.length === 0) {
    return Response.json({ attempted: 0, sent: 0 })
  }
  const bodyText = await request.text()
  const results = await settleInBatches(
    doNames,
    async (dn) => {
      const doId = env.WS_DO.idFromName("community-machine:" + dn)
      const stub = env.WS_DO.get(doId)
      const res = await stub.fetch(
        new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyText,
        }),
      )
      if (!res.ok) return { ok: false as const }
      return { ok: true as const, attempted: parseAttemptedCountReceipt(await res.json()) }
    },
    MACHINE_DO_FANOUT_CONCURRENCY,
  )
  let attempted = 0
  let transientFailure = false
  for (const result of results) {
    if (result.status === "rejected" || !result.value.ok) {
      transientFailure = true
      continue
    }
    attempted += result.value.attempted
  }
  if (transientFailure) {
    return Response.json({ error: "failed to forward agent wake" }, { status: 503 })
  }
  return Response.json({ attempted, sent: attempted })
}

export async function handleMachineWakeBatch({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/forward-agent-wake-batch$/)
  if (!match || request.method !== "POST") return null

  const machineId = decodePathSegment(match[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const parsedBody = await readBoundedJsonRequest(request, AGENT_WAKE_BATCH_BODY_MAX_BYTES)
  if (!parsedBody.ok) {
    return Response.json({ error: "invalid agent wake batch" }, { status: 400 })
  }
  const commands = parseAgentWakeBatchBody(parsedBody.value)
  if (!commands) {
    return Response.json({ error: "invalid agent wake batch" }, { status: 400 })
  }

  const reqLog = log.child({ traceId, machineId, commandCount: commands.length })
  reqLog.debug("forwarding batched agent:wake to machine")

  let doNames: string[] = []
  try {
    const shared = await import("@alook/shared")
    const db = shared.createDb((env as unknown as { DB: D1Database }).DB)
    doNames = await withD1Retry(
      () => queries.communityMachine.getActiveDoNamesForMachine(db, machineId),
      { route: "ws-do:agent-wake-batch-machine-resolution" },
    )
  } catch (err) {
    reqLog.error("failed to resolve machine doNames for batched agent wake", { err })
    return Response.json({ error: "failed to resolve machine" }, { status: 503 })
  }
  if (doNames.length === 0) {
    return Response.json({ attempted: 0, sent: 0 })
  }

  const bodyText = JSON.stringify({ commands })
  const results = await settleInBatches(
    doNames,
    async (dn) => {
      const doId = env.WS_DO.idFromName("community-machine:" + dn)
      const stub = env.WS_DO.get(doId)
      const res = await stub.fetch(
        new Request("http://internal/forward-agent-wake-batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyText,
        }),
      )
      if (!res.ok) return { ok: false as const }
      return { ok: true as const, attempted: parseAttemptedCountReceipt(await res.json()) }
    },
    MACHINE_DO_FANOUT_CONCURRENCY,
  )
  let attempted = 0
  let transientFailure = false
  for (const result of results) {
    if (result.status === "rejected" || !result.value.ok) {
      transientFailure = true
      continue
    }
    attempted += result.value.attempted
  }
  if (transientFailure) {
    return Response.json({ error: "failed to forward batched agent wake" }, { status: 503 })
  }
  return Response.json({ attempted, sent: attempted })
}
