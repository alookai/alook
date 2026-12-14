import { AGENT_WAKE_BATCH_BODY_MAX_BYTES, AGENT_WAKE_BATCH_MAX_COMMANDS, runWakeTriggerAuditsBatchSafe, sendWakeBatchToMachine, type WakeAuditInput } from "@alook/shared/wake-dispatch"
import type { Database } from "@alook/shared/db"
import type { HostCommand } from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

function createWakeWsDoEnv(env: ApiWsDoEnv, label: string) {
  return {
    WS_DO_WORKER: {
      fetch(input: string, init: RequestInit = {}) {
        const url = new URL(input)
        return wsDoFetch(env, url.pathname + url.search, init, {
          label,
          type: "agent:wake",
        })
      },
    },
  }
}

function chunkCommands(commands: readonly HostCommand[]): HostCommand[][] {
  if (commands.length <= 1) return commands.length === 1 ? [[commands[0]!]] : []
  const encoder = new TextEncoder()
  const chunks: HostCommand[][] = []
  let current: HostCommand[] = []
  let currentBytes = 16
  for (const command of commands) {
    const commandBytes = encoder.encode(JSON.stringify(command)).byteLength + 1
    if (
      current.length > 0
      && (current.length >= AGENT_WAKE_BATCH_MAX_COMMANDS
        || currentBytes + commandBytes > AGENT_WAKE_BATCH_BODY_MAX_BYTES)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 16
    }
    current.push(command)
    currentBytes += commandBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export async function sendDirectMachineWakes(
  env: ApiWsDoEnv,
  machineId: string,
  commands: readonly HostCommand[],
): Promise<{ attempted: boolean }> {
  if (commands.length === 0) return { attempted: false }
  const wakeEnv = createWakeWsDoEnv(env, machineId)
  const chunks = chunkCommands(commands)
  let attempted = false
  for (const chunk of chunks) {
    const res = await sendWakeBatchToMachine(wakeEnv, machineId, chunk)
    if (res.attempted) attempted = true
  }
  return { attempted }
}

export async function recordDirectWakeAudits(
  db: Database,
  env: ApiWsDoEnv | undefined,
  audits: readonly WakeAuditInput[],
  senderHandleByAuthorId: Map<string, Promise<string | null>> = new Map(),
): Promise<void> {
  if (audits.length === 0) return
  const wakeEnv = env ? createWakeWsDoEnv(env, "wake-audit") : undefined
  await runWakeTriggerAuditsBatchSafe(db, wakeEnv, audits, { senderHandleByAuthorId })
}
