import { createDb, queries } from "@alook/shared/db"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"

export type MachineCommandForwarding =
  | { kind: "resolution-failed"; cause: unknown }
  | { kind: "forward-failed" }
  | { kind: "forwarded"; sent: number; unsupported: number }

export type AgentLaunchPayload = {
  agentId: string
  config: Record<string, unknown>
  launchId: string
}

export function parseStrictObject(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return null
  }
  return raw
}

export function parseAgentLaunchPayload(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): (AgentLaunchPayload & { raw: Record<string, unknown> }) | null {
  const raw = parseStrictObject(value, allowedKeys)
  if (!raw) return null
  const { agentId, config, launchId } = raw
  if (
    typeof agentId !== "string" || agentId.length === 0
    || typeof launchId !== "string" || launchId.length === 0
    || !config || typeof config !== "object"
  ) {
    return null
  }
  return { agentId, config: config as Record<string, unknown>, launchId, raw }
}

export async function forwardMachineCommand(
  env: RouterContext["env"],
  machineId: string,
  destination: string,
  frame: string,
  opts?: { gated?: boolean },
): Promise<MachineCommandForwarding> {
  const gated = opts?.gated === true
  let doNames: string[]
  try {
    doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
  } catch (cause) {
    return { kind: "resolution-failed", cause }
  }
  let sent = 0
  let unsupported = 0
  let transientFailure = false
  for (const doName of doNames) {
    try {
      const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + doName))
      const response = await stub.fetch(new Request("http://internal" + destination, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: frame,
      }))
      if (!response.ok) { transientFailure = true; continue }
      const receipt: unknown = await response.json()
      if (!receipt || typeof receipt !== "object" || !("sent" in receipt)) {
        transientFailure = true
        continue
      }
      const rawSent = (receipt as { sent?: unknown }).sent
      if (
        typeof rawSent !== "number"
        || rawSent < 0
        || (gated ? !Number.isSafeInteger(rawSent) : !Number.isFinite(rawSent))
      ) {
        transientFailure = true
        continue
      }
      if (gated) {
        const rawUnsupported = (receipt as { unsupported?: unknown }).unsupported
        if (typeof rawUnsupported !== "number" || !Number.isSafeInteger(rawUnsupported) || rawUnsupported < 0) {
          transientFailure = true
          continue
        }
        unsupported += rawUnsupported
      }
      sent += rawSent
    } catch {
      transientFailure = true
    }
  }
  return sent === 0 && transientFailure
    ? { kind: "forward-failed" }
    : { kind: "forwarded", sent, unsupported }
}

export async function dispatchMachineCommandRoute(
  { request, env, url, traceId, log }: RouterContext,
  spec: {
    pattern: RegExp
    destination: string
    debugMessage?: string
    resolveErrorLog: string
    forwardError: string
    gated?: boolean
    invalidJsonError?: string
    invalidPayloadError?: string
    parseFrame: (payload: unknown) => Record<string, unknown> | null
  },
): Promise<Response | null> {
  const match = url.pathname.match(spec.pattern)
  if (!match || request.method !== "POST") return null

  const machineId = decodePathSegment(match[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const reqLog = log.child({ traceId, machineId })
  if (spec.debugMessage) reqLog.debug(spec.debugMessage)

  const parsed = await readBoundedJsonRequest(request, 64 * 1024)
  if (!parsed.ok) {
    const status = parsed.reason === "oversized" ? 413 : 400
    return Response.json({ error: spec.invalidJsonError ?? "invalid payload" }, { status })
  }
  const frame = spec.parseFrame(parsed.value)
  if (!frame) return Response.json({ error: spec.invalidPayloadError ?? "invalid payload" }, { status: 400 })

  const outcome = await forwardMachineCommand(env, machineId, spec.destination, JSON.stringify(frame), {
    gated: spec.gated,
  })
  if (outcome.kind === "resolution-failed") {
    reqLog.error(spec.resolveErrorLog, { err: outcome.cause })
    return Response.json({ error: "failed to resolve machine" }, { status: 503 })
  }
  if (outcome.kind === "forward-failed") {
    return Response.json({ error: spec.forwardError }, { status: 503 })
  }
  return Response.json(spec.gated ? { sent: outcome.sent, unsupported: outcome.unsupported } : { sent: outcome.sent })
}

export async function fanOutStrictGatedMachineCommand(
  env: RouterContext["env"],
  doNames: readonly string[],
  destination: string,
  payload: unknown,
  opts?: { singleSocket?: boolean },
): Promise<{ sent: number; unsupported: number }> {
  let sent = 0
  let unsupported = 0
  const body = JSON.stringify(payload)
  for (const name of doNames) {
    const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + name))
    const response = await stub.fetch(new Request(`http://internal${destination}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }))
    if (!response.ok) throw 0
    const receipt = await response.json() as { sent?: unknown; unsupported?: unknown }
    if (
      !Number.isSafeInteger(receipt.sent) || (receipt.sent as number) < 0
      || !Number.isSafeInteger(receipt.unsupported) || (receipt.unsupported as number) < 0
    ) {
      throw 0
    }
    sent += receipt.sent as number
    unsupported += receipt.unsupported as number
    if (opts?.singleSocket && sent > 0) break
  }
  return { sent, unsupported }
}

export async function fanOutSyncMachineRpc(
  env: RouterContext["env"],
  doNames: readonly string[],
  destination: string,
  payload: unknown,
): Promise<Response> {
  let sawUnsupported = false
  let sawUnavailable = false
  const body = JSON.stringify(payload)
  for (const name of doNames) {
    try {
      const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + name))
      const response = await stub.fetch(new Request(`http://internal${destination}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }))
      if (!response.ok) {
        sawUnavailable = true
        continue
      }
      const result = (await response.json()) as { ok?: boolean; code?: string; frame?: unknown }
      if (result.ok) return Response.json(result)
      if (result.code === "unsupported") sawUnsupported = true
      if (result.code === "timeout") return Response.json(result, { status: 504 })
    } catch {
      sawUnavailable = true
    }
  }
  if (sawUnsupported) return Response.json({ ok: false, code: "unsupported" }, { status: 409 })
  if (sawUnavailable) return Response.json({ ok: false, code: "unavailable" }, { status: 503 })
  return Response.json({ ok: false, code: "machine_offline" }, { status: 409 })
}
