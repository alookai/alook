import { AGENT_WAKE_BATCH_BODY_MAX_BYTES } from "@alook/shared/wake-dispatch"
import { PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES } from "@alook/shared/bot-private-inbox-dispatch"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { parseAttemptedCountReceipt } from "@alook/shared"
import {
  parseAgentEventBatchBody,
  parseAgentWakeBatchBody,
  readBoundedJsonRequest,
} from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"
import { settleInBatches } from "../settle-in-batches"

const MACHINE_DO_FANOUT_CONCURRENCY = 6

export async function handleMachinePush({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  // POST /community-machine/by-id/<machineId>/push (and /push-batch) — push
  // HostCommand frame(s) to the daemon connection for this machine.
  const pushToMachine = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/(push|push-batch)$/)
  if (!pushToMachine || request.method !== "POST") return null

  const machineId = decodePathSegment(pushToMachine[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const isBatch = pushToMachine[2] === "push-batch"
  const reqLog = log.child({ traceId, machineId })

  let bodyText: string
  if (isBatch) {
    const parsed = await readBoundedJsonRequest(request, PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES)
    const rawCommands = parsed.ok ? parseAgentEventBatchBody(parsed.value) : null
    if (!rawCommands) {
      return Response.json({ error: "invalid push batch" }, { status: 400 })
    }
    bodyText = JSON.stringify({ commands: rawCommands })
    reqLog.debug("pushing bot event batch to machine", { commandCount: rawCommands.length })
  } else {
    bodyText = await request.text()
    reqLog.debug("pushing bot event to machine")
  }

  let doNames: string[] = []
  try {
    doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
  } catch {
    return Response.json({ sent: 0 })
  }
  if (doNames.length === 0) {
    return Response.json({ sent: 0 })
  }
  const destination = isBatch ? "/push-batch" : "/push"
  const results = await settleInBatches(
    doNames,
    async (dn) => {
      const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + dn))
      const res = await stub.fetch(
        new Request(`http://internal${destination}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyText,
        }),
      )
      if (!res.ok) {
        void res.body?.cancel()
        return 0
      }
      const receipt = await res.json() as { sent?: unknown }
      return typeof receipt.sent === "number" && Number.isSafeInteger(receipt.sent) && receipt.sent >= 0
        ? receipt.sent
        : 0
    },
    MACHINE_DO_FANOUT_CONCURRENCY,
  )
  let delivered = 0
  for (const result of results) {
    if (result.status === "fulfilled") delivered += result.value
  }
  return Response.json({ sent: delivered })
}

async function forwardMachineWakeRequest(
  env: RouterContext["env"],
  machineId: string,
  reqLog: ReturnType<RouterContext["log"]["child"]>,
  options: {
    readonly destination: string
    readonly bodyText: string
    readonly retryRoute: string
    readonly debugMessage: string
    readonly resolveErrorLog: string
    readonly forwardErrorMessage: string
  },
): Promise<Response> {
  reqLog.debug(options.debugMessage)
  let doNames: string[] = []
  try {
    doNames = await withD1Retry(
      () => queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId),
      { route: options.retryRoute },
    )
  } catch (err) {
    reqLog.error(options.resolveErrorLog, { err })
    return Response.json({ error: "failed to resolve machine" }, { status: 503 })
  }
  if (doNames.length === 0) {
    return Response.json({ attempted: 0, sent: 0 })
  }
  const results = await settleInBatches(
    doNames,
    async (dn) => {
      const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + dn))
      const res = await stub.fetch(
        new Request(`http://internal${options.destination}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: options.bodyText,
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
    return Response.json({ error: options.forwardErrorMessage }, { status: 503 })
  }
  return Response.json({ attempted, sent: attempted })
}

export async function handleMachineWake({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/forward-agent-wake$/)
  if (!match || request.method !== "POST") return null

  const machineId = decodePathSegment(match[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  return forwardMachineWakeRequest(env, machineId, log.child({ traceId, machineId }), {
    destination: "/forward-agent-wake",
    bodyText: await request.text(),
    retryRoute: "ws-do:agent-wake-machine-resolution",
    debugMessage: "forwarding agent:wake to machine",
    resolveErrorLog: "failed to resolve machine doNames for agent wake",
    forwardErrorMessage: "failed to forward agent wake",
  })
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
  return forwardMachineWakeRequest(
    env,
    machineId,
    log.child({ traceId, machineId, commandCount: commands.length }),
    {
      destination: "/forward-agent-wake-batch",
      bodyText: JSON.stringify({ commands }),
      retryRoute: "ws-do:agent-wake-batch-machine-resolution",
      debugMessage: "forwarding batched agent:wake to machine",
      resolveErrorLog: "failed to resolve machine doNames for batched agent wake",
      forwardErrorMessage: "failed to forward batched agent wake",
    },
  )
}
