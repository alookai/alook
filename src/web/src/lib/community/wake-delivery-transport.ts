import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  AGENT_WAKE_BATCH_BODY_MAX_BYTES,
  AGENT_WAKE_BATCH_MAX_COMMANDS,
  runWakeTriggerAuditSafe,
  sendWakeBatchToMachine,
  type Database,
  type HostCommand,
  type WakeAuditInput,
} from "@alook/shared"
import { wsDoFetch } from "@/lib/broadcast"

const AUDIT_CONCURRENCY = 6

function createWakeWsDoEnv(env: Env, label: string) {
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
  machineId: string,
  commands: readonly HostCommand[],
): Promise<{ attempted: boolean }> {
  if (commands.length === 0) return { attempted: false }
  const { env } = getCloudflareContext()
  const wakeEnv = createWakeWsDoEnv(env as Env, machineId)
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
  audits: readonly WakeAuditInput[],
  senderHandleByAuthorId: Map<string, Promise<string | null>> = new Map(),
): Promise<void> {
  if (audits.length === 0) return
  let wakeEnv: ReturnType<typeof createWakeWsDoEnv> | undefined
  try {
    const { env } = getCloudflareContext()
    wakeEnv = createWakeWsDoEnv(env as Env, "wake-audit")
  } catch {
    wakeEnv = undefined
  }
  const auditOptions = { senderHandleByAuthorId }
  let next = 0
  const workers = Array.from({ length: Math.min(AUDIT_CONCURRENCY, audits.length) }, async () => {
    while (next < audits.length) {
      const index = next++
      await runWakeTriggerAuditSafe(db, wakeEnv, audits[index]!, auditOptions)
    }
  })
  await Promise.all(workers)
}
