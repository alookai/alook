import { isValidLocalMachineId, MachineUpdateRuntimeCommandSchema, readBoundedTextRequest } from "@alook/shared"
import { OwnerAuthEnvelopeSchema, OwnerRevocationListHostCommandSchema } from "@alook/shared/owner-auth"
import { relayTunnelToMachine } from "../ws-durable/machine-control"
import {
  dispatchMachineCommandRoute,
  forwardMachineCommand,
  parseAgentLaunchPayload,
  parseStrictObject,
} from "./machine-command-forwarding"
import { decodePathSegment, type RouterContext } from "../router-context"

const RESET_KEYS = new Set(["agentId", "config", "launchId"])
const BATCH_RESET_KEYS = new Set(["resets"])
const NAP_KEYS = new Set(["agentId", "config", "launchId", "handoff"])

export async function handleMachineLifecycleCommand({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const route = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/forward-(update|stop|refresh)$/)
  if (!route || request.method !== "POST") return null

  const machineId = decodePathSegment(route[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const stopping = route[2] === "stop"
  const refreshing = route[2] === "refresh"
  const gated = stopping || refreshing
  const command = refreshing ? "machine:refresh" : stopping ? "machine:stop" : "machine:update"
  const destination = refreshing ? "/refresh" : stopping ? "/stop" : "/push"
  const reqLog = log.child({ traceId, machineId })
  reqLog.debug("forwarding machine lifecycle command", { command })

  let frame: Record<string, unknown> = { type: command }
  if (command === "machine:update" && request.body !== null) {
    const read = await readBoundedTextRequest(request, 64 * 1024)
    if (!read.ok) return Response.json({ error: "invalid json" }, { status: read.reason === "oversized" ? 413 : 400 })
    if (read.text.trim().length > 0) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(read.text)
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 })
      }
      const rawAuth = parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown>).ownerAuth
        : undefined
      if (rawAuth !== undefined) {
        const checked = OwnerAuthEnvelopeSchema.safeParse(rawAuth)
        if (!checked.success) return Response.json({ error: "invalid ownerAuth" }, { status: 400 })
        frame = { type: command, ownerAuth: checked.data }
      }
    }
  }
  const outcome = await forwardMachineCommand(env, machineId, destination, JSON.stringify(frame), { gated })
  if (outcome.kind === "resolution-failed") {
    reqLog.error("failed to resolve machine doNames", { command, err: outcome.cause })
    return Response.json({ error: "failed to resolve machine" }, { status: 503 })
  }
  if (outcome.kind === "forward-failed") {
    return Response.json({ error: `failed to forward machine ${route[2]}` }, { status: 503 })
  }
  return Response.json(gated ? { sent: outcome.sent, unsupported: outcome.unsupported } : { sent: outcome.sent })
}

export async function handleMachineRuntimeUpdate(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-runtime-update$/,
    destination: "/runtime-update",
    gated: true,
    invalidJsonError: "invalid json",
    invalidPayloadError: "invalid runtime update payload",
    resolveErrorLog: "failed to resolve machine doNames for runtime update",
    forwardError: "failed to forward runtime update",
    parseFrame: (raw) => {
      const parsed = MachineUpdateRuntimeCommandSchema.safeParse(
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? { type: "machine:update_runtime", ...(raw as Record<string, unknown>) }
          : null,
      )
      return parsed.success ? (parsed.data as unknown as Record<string, unknown>) : null
    },
  })
}

export async function handleMachineOwnerRevocationList(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-owner-revocation-list$/,
    destination: "/owner-revocation-list",
    gated: true,
    invalidJsonError: "invalid json",
    invalidPayloadError: "invalid owner revocation list payload",
    resolveErrorLog: "failed to resolve machine doNames for owner revocation list",
    forwardError: "failed to forward owner revocation list",
    parseFrame: (raw) => {
      const parsed = OwnerRevocationListHostCommandSchema.safeParse(
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? { type: "owner:revocation_list", ...(raw as Record<string, unknown>) }
          : null,
      )
      return parsed.success ? (parsed.data as unknown as Record<string, unknown>) : null
    },
  })
}

export async function handleMachineReset(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-agent-reset$/,
    destination: "/push",
    debugMessage: "forwarding agent:reset to machine",
    resolveErrorLog: "failed to resolve machine doNames for agent reset",
    forwardError: "failed to forward agent reset",
    parseFrame: (payload) => {
      const parsed = parseAgentLaunchPayload(payload, RESET_KEYS)
      if (!parsed) return null
      return { type: "agent:reset", agentId: parsed.agentId, config: parsed.config, launchId: parsed.launchId }
    },
  })
}

export async function handleMachineBatchReset(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-batch-reset$/,
    destination: "/push",
    debugMessage: "forwarding machine:reset_all to machine",
    resolveErrorLog: "failed to resolve machine doNames for batch reset",
    forwardError: "failed to forward batch reset",
    parseFrame: (payload) => {
      const raw = parseStrictObject(payload, BATCH_RESET_KEYS)
      if (!raw || !Array.isArray(raw.resets)) return null
      const resets: Array<{ agentId: string; config: unknown; launchId: string }> = []
      for (const item of raw.resets) {
        const parsed = parseAgentLaunchPayload(item, RESET_KEYS)
        if (!parsed) return null
        resets.push({ agentId: parsed.agentId, config: parsed.config, launchId: parsed.launchId })
      }
      return { type: "machine:reset_all", resets }
    },
  })
}

export async function handleMachineNap(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-agent-nap$/,
    destination: "/push",
    debugMessage: "forwarding agent:nap to machine",
    resolveErrorLog: "failed to resolve machine doNames for agent nap",
    forwardError: "failed to forward agent nap",
    parseFrame: (payload) => {
      const parsed = parseAgentLaunchPayload(payload, NAP_KEYS)
      if (!parsed) return null
      const { handoff } = parsed.raw
      if (handoff !== undefined && (typeof handoff !== "string" || handoff.trim().length === 0)) return null
      return { type: "agent:nap", agentId: parsed.agentId, config: parsed.config, launchId: parsed.launchId, handoff }
    },
  })
}

export async function handleMachineForceClose({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const forceClose = url.pathname.match(/^\/community-machine\/([^/]+)\/force-close$/)
  if (!forceClose || request.method !== "POST") return null

  const doName = decodePathSegment(forceClose[1])
  if (!doName) return Response.json({ error: "invalid doName" }, { status: 400 })
  const reqLog = log.child({ traceId, doName })
  reqLog.debug("force-closing community machine")

  const doId = env.WS_DO.idFromName("community-machine:" + doName)
  const stub = env.WS_DO.get(doId)
  const body = request.body ? await request.text() : ""
  return stub.fetch(new Request(
    "http://internal/force-close",
    body
      ? { method: "POST", headers: { "content-type": "application/json" }, body }
      : { method: "POST" },
  ))
}

export async function handleMachineTunnel({ request, env, url }: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/tunnel$/)
  if (!match || request.method !== "POST") return null

  const machineId = decodePathSegment(match[1])
  if (!machineId || !isValidLocalMachineId(machineId)) {
    return Response.json(
      { error: "invalid machineId", code: "INVALID_MACHINE_ID" },
      { status: 400 },
    )
  }

  const body = await request.text()
  const relayed = await relayTunnelToMachine(env, machineId, body)
  return new Response(relayed.text, {
    status: relayed.status,
    headers: { "content-type": "application/json" },
  })
}
