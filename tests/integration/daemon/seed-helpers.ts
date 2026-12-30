/**
 * Shared real-infra seeding for `control-plane.test.ts` and
 * `credential-chain.test.ts` — both need the same "one human owner, one
 * server+channel, one paired machine, one bot bound to it" fixture; this
 * factors it into one place instead of duplicating the HTTP/SQL sequence.
 */
import { randomUUID } from "crypto"
import {
  sqlQuery,
  sqlRun,
  sessionRequest,
  pairAndActivateMachine,
  seedCommunityBot,
  cleanupCommunityBot,
  cleanupPairedMachine,
  type TestSeed,
  type PairedMachine,
  type SeededCommunityBot,
} from "@alook/test-utils"
import { computeDiscriminator, formatHandle } from "@alook/shared"

export function nanoid() {
  return randomUUID().replace(/-/g, "").slice(0, 21)
}

export interface DaemonItFixture {
  serverId: string
  serverHandle: string
  channelId: string
  /**
   * Top-level channel NAME — the only way agent surfaces address a channel.
   * `resolveChannelByNameForMember` is name-only (migration 0057's partial
   * unique index; agent refs never accept ids), so canonical community REST
   * agent doors receive the ref as `/serverHandle/channelName`,
   * while the `/c` UI REST routes (`/api/community/channels/:id/*`) still key
   * on `channelId`.
   */
  channelName: string
  paired: PairedMachine
  bot: SeededCommunityBot
}

export async function seedPairedBot(seed: TestSeed, cookie: string): Promise<DaemonItFixture> {
  const now = new Date().toISOString()
  const serverId = `srv_${nanoid()}`
  const serverName = `Daemon IT Server ${serverId.slice(-8)}`
  const serverDiscriminator = computeDiscriminator(serverId)
  const channelId = `chn_${nanoid()}`
  const channelName = "general"
  sqlRun(
    `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    serverId,
    serverName,
    serverDiscriminator,
    "",
    seed.userId,
    now,
  )
  const [server] = sqlQuery<{ name: string; discriminator: string }>(
    `SELECT name, discriminator FROM community_server WHERE id = ?`,
    serverId,
  )
  if (!server) throw new Error(`seedPairedBot: server ${serverId} was not persisted`)
  const serverHandle = formatHandle(server.name, server.discriminator)
  sqlRun(
    `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)`,
    `mem_${nanoid()}`,
    serverId,
    seed.userId,
    "owner",
    now,
  )
  sqlRun(
    `INSERT INTO community_channel (id, server_id, name, type, position, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    channelId,
    serverId,
    channelName,
    "text",
    0,
    now,
  )

  const paired = await pairAndActivateMachine(cookie)
  const bot = seedCommunityBot({ ownerUserId: seed.userId, serverId, machineId: paired.machineId, runtime: "claude" })

  return { serverId, serverHandle, channelId, channelName, paired, bot }
}

export function cleanupPairedBot(seed: TestSeed, fixture: DaemonItFixture): void {
  try {
    sqlRun(`DELETE FROM community_message WHERE channel_id = ?`, fixture.channelId)
    sqlRun(`DELETE FROM community_channel WHERE id = ?`, fixture.channelId)
    sqlRun(`DELETE FROM community_server_member WHERE server_id = ?`, fixture.serverId)
    sqlRun(`DELETE FROM community_server WHERE id = ?`, fixture.serverId)
  } catch { /* ignore */ }
  cleanupCommunityBot(fixture.bot)
  cleanupPairedMachine(fixture.paired, seed.userId)
}

export async function assertResOk(res: Response, label: string): Promise<void> {
  if (res.ok) return
  let body = ""
  try { body = (await res.text()).slice(0, 500) } catch { body = "<unreadable body>" }
  throw new Error(`${label}: expected ok, got HTTP ${res.status} ${res.statusText} — body: ${body}`)
}

export async function waitForAsync<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 15_000,
  intervalMs = 200,
  describeTimeout?: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastDetail = "no attempt yet"
  for (; ;) {
    try {
      const v = await check()
      if (v !== undefined) return v
      lastDetail = "check returned undefined"
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err)
    }
    if (Date.now() > deadline) {
      const extra = describeTimeout ? `; ${describeTimeout()}` : ""
      throw new Error(`waitForAsync: timed out (${lastDetail}${extra})`)
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

export async function waitForMachineOnline(
  machineId: string,
  ownerCookie: string,
  expectedDaemonVersion: string,
  activeChannel?: { readonly status: string },
  timeoutMs = 15_000,
): Promise<void> {
  let lastHttpStatus: number | null = null
  let lastStatus: string | undefined
  let lastDaemonVersion: string | undefined
  let lastBodySnippet: string | null = null
  const outcome = await waitForAsync<"online" | "closed">(
    async () => {
      if (activeChannel?.status === "closed") return "closed"
      const res = await sessionRequest("/api/community/machines?view=list", ownerCookie)
      lastHttpStatus = res.status
      const raw = await res.text()
      if (!res.ok) {
        lastBodySnippet = raw.slice(0, 200)
        throw new Error(`machine list read failed status=${res.status} body=${lastBodySnippet}`)
      }
      if (!raw.trim()) {
        lastBodySnippet = "<empty body>"
        throw new Error("machine list read returned empty body")
      }
      lastBodySnippet = raw.slice(0, 200)
      const body = JSON.parse(raw) as {
        machines: Array<{ id: string; status: string; daemonVersion: string }>
      }
      const machine = body.machines.find((m) => m.id === machineId)
      lastStatus = machine?.status
      lastDaemonVersion = machine?.daemonVersion
      lastBodySnippet = null
      return machine?.status === "online" && machine.daemonVersion === expectedDaemonVersion
        ? "online"
        : undefined
    },
    timeoutMs,
    200,
    () => {
      const statusPart = `status=${lastStatus === undefined ? "missing" : JSON.stringify(lastStatus)}`
      const verValue = lastDaemonVersion === undefined ? "missing" : JSON.stringify(lastDaemonVersion)
      const verPart = `daemonVersion=${verValue}`
      const bodyPart = lastBodySnippet !== null ? ` body=${JSON.stringify(lastBodySnippet)}` : ""
      const channelPart = activeChannel ? ` channelStatus=${activeChannel.status}` : ""
      return `httpStatus=${lastHttpStatus ?? "none"} ${statusPart} ${verPart}${channelPart}${bodyPart}`
    },
  )
  if (outcome === "closed") {
    throw new Error("control channel closed before machine reached online status")
  }
}
