import { AgentInterruptRequestSchema, SDK_WS_SESSION_PREFIX } from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { setBoundedMapEntry } from "./bounded-map"
import type { UserConnectionState, WsDurableContext } from "./internal"

const AGENT_INTERRUPT_COOLDOWN_MS = 500
const AGENT_INTERRUPT_WINDOW_MS = 2_000
const AGENT_INTERRUPT_MAX_PER_WINDOW = 6
const MAX_TRACKED_AGENTS_PER_SOCKET = 64

type SocketInterruptState = {
  perAgent: Map<string, number>
  recentCalls: number[]
}

const interruptStates = new WeakMap<WebSocket, SocketInterruptState>()

function allowAgentInterrupt(ws: WebSocket | undefined, agentId: string): boolean {
  if (!ws) return true
  let socketState = interruptStates.get(ws)
  if (!socketState) {
    socketState = { perAgent: new Map(), recentCalls: [] }
    interruptStates.set(ws, socketState)
  }
  const now = Date.now()
  while (socketState.recentCalls.length > 0 && now - socketState.recentCalls[0]! >= AGENT_INTERRUPT_WINDOW_MS) {
    socketState.recentCalls.shift()
  }
  if (socketState.recentCalls.length >= AGENT_INTERRUPT_MAX_PER_WINDOW) return false
  const lastAt = socketState.perAgent.get(agentId)
  if (lastAt !== undefined && now - lastAt < AGENT_INTERRUPT_COOLDOWN_MS) return false
  socketState.recentCalls.push(now)
  setBoundedMapEntry(socketState.perAgent, agentId, now, MAX_TRACKED_AGENTS_PER_SOCKET)
  return true
}

export async function handleUserAgentInterrupt(
  context: WsDurableContext,
  state: UserConnectionState,
  parsed: unknown,
  ws?: WebSocket,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "agent:interrupt") return false
  if (state.sdkReadOnly || state.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) return true
  const request = AgentInterruptRequestSchema.safeParse(parsed)
  if (!request.success) return true
  if (!allowAgentInterrupt(ws, request.data.agentId)) return true

  try {
    const db = createDb(context.env.DB)
    const binding = await withD1Retry(
      () => queries.communityBot.getBotBindingWithOwner(db, request.data.agentId),
      { route: "ws-do:agent-interrupt-binding" },
    )
    if (!binding || !binding.isActive || binding.ownerUserId !== state.userId) return true
    const doNames = await withD1Retry(
      () => queries.communityMachine.getActiveDoNamesForMachine(db, binding.machineId),
      { route: "ws-do:agent-interrupt-machine" },
    )
    const body = JSON.stringify(request.data)
    for (const doName of doNames) {
      try {
        const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName("community-machine:" + doName))
        await stub.fetch(new Request("http://internal/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }))
      } catch (err) {
        context.log.warn("agent interrupt push failed", { agentId: request.data.agentId, doName, err: String(err) })
      }
    }
    if (doNames.length === 0) context.log.warn("agent interrupt route unavailable", { agentId: request.data.agentId })
  } catch (err) {
    context.log.warn("agent interrupt routing failed", { agentId: request.data.agentId, err: String(err) })
  }
  return true
}
