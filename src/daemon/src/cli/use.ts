import { registerOnboardSetup } from "./use-onboard-setup.js"
import { randomUUID } from "node:crypto"
import type { Command } from "commander"
import { readFile, stat } from "node:fs/promises"
import { z } from "zod"
import { MAX_SERVER_DESCRIPTION_LENGTH, MAX_SERVER_NAME_LENGTH, MAX_MESSAGE_CONTENT_LENGTH } from "@alook/shared/constants/community"
import { parseNameAndTag } from "@alook/shared/lib/discriminator"

const ServerInput = z.strictObject({ name: z.string().trim().min(1).max(MAX_SERVER_NAME_LENGTH), description: z.string().max(MAX_SERVER_DESCRIPTION_LENGTH).optional() })
const BackendList = z.array(z.object({
  id: z.string().min(1), version: z.string().optional(), health: z.enum(["healthy", "unhealthy"]),
  modelRequired: z.boolean(),
}))

const ServerChannels = z.array(z.object({ name: z.string().min(1), type: z.enum(["text", "forum"]), ref: z.string().min(1) }))

const MemberList = z.object({
  server: z.string().min(1), url: z.url(),
  members: z.array(z.object({ handle: z.string().min(1), role: z.string().min(1) })),
  hasMore: z.boolean(), cursor: z.string().min(1).optional(),
}).refine((value) => !value.hasMore || Boolean(value.cursor))

const ModelList = z.object({
  machineId: z.string().min(1), backendId: z.string().min(1), source: z.enum(["fresh_discovery", "cached_report"]), requestId: z.string().min(1),
  readAt: z.string(), observedAt: z.iso.datetime(), modelRequired: z.boolean(), defaultModelId: z.string().nullable(),
  models: z.array(z.object({ id: z.string().min(1), displayName: z.string().optional(),
    reasoningEfforts: z.array(z.object({ value: z.string().min(1), description: z.string().optional() })),
    defaultReasoningEffort: z.string().nullable(),
  })).nullable(),
})

async function readAccessCode(file: string | undefined): Promise<string> {
  let secret = process.env.ALOOK_ACCESS_CODE?.trim()
  if (file) {
    if ((await stat(file)).size > 1024) throw new Error("Access code file is too large")
    secret = (await readFile(file, "utf8")).trim()
  }
  if (!secret || !/^aac_[a-f0-9]{64}$/.test(secret)) throw new Error("Set ALOOK_ACCESS_CODE or use --access-code-file with an Automation access code")
  return secret
}

function serverOrigin(value: string): string {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("--server-url must be a server origin")
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("--server-url requires HTTPS, except for local development")
  return url.origin
}

function parseInput<T>(value: string, schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }): T {
  if (Buffer.byteLength(value, "utf8") > 131072) throw new Error("Automation request is too large")
  let input: unknown
  try { input = JSON.parse(value) } catch { throw new Error("Invalid request JSON") }
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "))
  return parsed.data
}

const InviteInput = z.strictObject({
  server: z.string().max(128).refine((value) => Boolean(parseNameAndTag(value)), "Use a full server handle"),
  friend: z.string().max(128).refine((value) => Boolean(parseNameAndTag(value)), "Use a full friend handle"),
})

export function registerUseCommands(program: Command, output: (value: { success: unknown }) => void) {
  const use = program.command("use").description("user Automation access: read lists, create resources, invite friends and send messages; no daemon connection required")
    .option("--access-code-file <path>", "read the code from a file instead of ALOOK_ACCESS_CODE")
    .option("--server-url <url>", "server origin (or ALOOK_SERVER_URL; defaults to production)")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
  const request = async (path: string, body?: unknown, timeoutMs = 30_000) => {
    const options = use.opts<{ accessCodeFile?: string; serverUrl?: string }>()
    const origin = serverOrigin(options.serverUrl || process.env.ALOOK_SERVER_URL || "https://alook.ai")
    const secret = await readAccessCode(options.accessCodeFile)
    let response: Response
    try {
      response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      })
    } catch { throw new Error(body === undefined ? "Automation request failed" : "Automation request failed; the result may be unknown. Do not retry automatically.") }
    let raw: unknown
    try { raw = await response.json() } catch { throw new Error(`Automation returned HTTP ${response.status} without a valid result; do not retry automatically`) }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Automation returned an invalid result")
    const result = raw as Record<string, unknown>
    if (!response.ok) {
      const message = typeof result.error === "string" ? result.error.replaceAll(secret, "[redacted]") : `Automation failed: HTTP ${response.status}`
      const cleanup = path === "/api/community/automation/onboard-setup" && result.cleanup === "incomplete"
        ? z.object({ server: z.string().max(128).refine(value => Boolean(parseNameAndTag(value))) }).safeParse(result.remaining) : null
      const cleanupHint = cleanup ? `Cleanup incomplete. Inspect remaining resources: ${cleanup.success ? JSON.stringify(cleanup.data).replaceAll(secret, "[redacted]") : "check servers and bots in Alook"}.` : undefined
      throw Object.assign(new Error(message), {
        ...(typeof result.code === "string" ? { code: result.code.replaceAll(secret, "[redacted]") } : {}),
        ...((cleanupHint || response.status === 429) ? { hint: [cleanupHint, response.status === 429 ? `Retry after ${response.headers.get("Retry-After") ?? "the indicated"} seconds` : undefined].filter(Boolean).join(" ") } : {}),
      })
    }
    return { result, origin }
  }
  registerOnboardSetup(use, request, output)
  use.command("expire").description("expire the supplied access code immediately").action(async () => {
    const { result } = await request("/api/community/automation/expire", {})
    if (result.expired !== true) throw new Error("Automation returned an invalid expiration result")
    output({ success: { expired: true } })
  })
  use.command("message").exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} }).description("send a UTF-8 file as yourself or an owned bot")
    .option("--send", "send one message")
    .requiredOption("--target <ref>", "channel or DM ref")
    .requiredOption("--as <identity>", "me or @name#NNNN of your bot")
    .requiredOption("--file <path>", "UTF-8 message body file")
    .action(async (options: { send?: boolean; target: string; as: string; file: string }) => {
      if (!options.send) throw new Error("Use message --send")
      const info = await stat(options.file)
      if (!info.isFile() || info.size > MAX_MESSAGE_CONTENT_LENGTH * 4) throw new Error("Message file is invalid or too large")
      const bytes = await readFile(options.file)
      if (bytes.length > MAX_MESSAGE_CONTENT_LENGTH * 4) throw new Error("Message file is too large")
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
      const { AutomationMessageSendSchema, AutomationMessageSentSchema } = await import("@alook/shared")
      const body = parseInput(JSON.stringify({ target: options.target, as: options.as, content, nonce: randomUUID() }), AutomationMessageSendSchema)
      const { result } = await request("/api/community/automation/messages", body)
      if (result.state === "blocked") throw Object.assign(new Error("Bot has unread messages; use its normal inbox pull before sending"), { code: "unaligned" })
      const sent = AutomationMessageSentSchema.safeParse(result)
      if (!sent.success) throw new Error("Automation returned an invalid message result")
      output({ success: sent.data })
    })
  for (const kind of ["bot", "server", "machine", "friend"] as const) {
    const command = use.command(kind).description(`Automation ${kind} operations`).exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    if (kind === "bot" || kind === "server") command.option("--create <json>", kind === "bot" ? 'bot JSON (required: name, machineId, backendId; optional: description, model, reasoningEffort), e.g. {"name":"Mireille","machineId":"m_123","backendId":"claude","description":"Personal butler"}' : 'server JSON (required: name; optional: description), e.g. {"name":"CastPulse","description":"Product hub"}')
    if (kind !== "bot") command.option("--list", `list minimal ${kind} identities`)
    if (kind === "machine") command.option("--list-models", "fetch fresh backend models and reasoning efforts").option("--refresh", "bypass the five-minute model cache").option("--id <machine-id>", "target machine ID for --list-models").option("--backend <backend-id>", "target backend ID for --list-models")
    if (kind === "server") command.option("--invite <json>", 'invite JSON (full handles), e.g. {"server":"CastPulse#1234","friend":"Mireille#0042"}').option("--members <server>", "list joined members by full server handle").option("--cursor <cursor>", "next page cursor for --members")
    command.action(async () => {
      const options = command.opts<{ create?: string; list?: boolean; invite?: string; listModels?: boolean; id?: string; backend?: string; refresh?: boolean; members?: string; cursor?: string }>()
      if ([options.create !== undefined, options.list === true, options.invite !== undefined, options.listModels === true, options.members !== undefined].filter(Boolean).length !== 1) throw new Error("Choose exactly one action: --create, --list, --invite, --list-models, or --members")
      if (options.cursor !== undefined && options.members === undefined) throw new Error("--cursor requires --members")
      if (options.members !== undefined) {
        if (!parseNameAndTag(options.members)) throw new Error("Use a full server handle")
        const query = options.cursor ? `?${new URLSearchParams({ cursor: options.cursor })}` : ""
        const { result } = await request(`/api/community/automation/servers/${encodeURIComponent(options.members)}/members${query}`)
        const parsed = MemberList.safeParse(result)
        if (!parsed.success || parsed.data.server !== options.members) throw new Error("Automation returned an invalid member list")
        output({ success: parsed.data })
        return
      }
      if (options.listModels) {
        if (!options.id?.trim() || !options.backend?.trim()) throw new Error("--list-models requires --id and --backend")
        const requestId = randomUUID()
        const { result } = await request(`/api/community/automation/machines/${encodeURIComponent(options.id)}/discover-models`, { requestId, runtimeId: options.backend, ...(options.refresh ? { refresh: true } : {}) }, 55_000)
        const parsed = ModelList.safeParse(result)
        if (!parsed.success || parsed.data.machineId !== options.id || parsed.data.backendId !== options.backend || parsed.data.requestId !== requestId) throw new Error("Automation returned an invalid model list")
        output({ success: parsed.data })
        return
      }
      if (options.id !== undefined || options.backend !== undefined || options.refresh) throw new Error("--id, --backend and --refresh require --list-models")
      if (options.list) {
        const key = `${kind}s`
        const { result } = await request(kind === "friend" ? "/api/community/automation/friends" : `/api/community/automation/${key}`)
        const rows = result[key]
        if (!Array.isArray(rows)) throw new Error("Automation returned an invalid list")
        const list = rows.map((row: unknown) => {
          if (!row || typeof row !== "object" || !("name" in row) || typeof row.name !== "string") throw new Error("Automation returned an invalid identity")
          if (kind === "machine" && "id" in row && typeof row.id === "string" && "status" in row && (row.status === "online" || row.status === "offline")) {
            const backends = BackendList.safeParse("backends" in row ? row.backends : undefined)
            if (!backends.success) throw new Error("Automation returned an invalid backend list")
            return { id: row.id, name: row.name, status: row.status, backends: backends.data }
          }
          if (kind === "friend" && "handle" in row && typeof row.handle === "string" && "is_my_bot" in row && typeof row.is_my_bot === "boolean") return { name: row.name, handle: row.handle, is_my_bot: row.is_my_bot }
          if (kind === "server" && "handle" in row && typeof row.handle === "string") {
            const channels = ServerChannels.safeParse("channels" in row ? row.channels : undefined)
            if (!channels.success) throw new Error("Automation returned an invalid server channel list")
            return { name: row.name, handle: row.handle, channels: channels.data }
          }
          throw new Error("Automation returned an invalid identity")
        })
        output({ success: { [key]: list } })
        return
      }
      if (options.invite !== undefined) {
        const input = parseInput(options.invite, InviteInput)
        const { result } = await request(`/api/community/automation/servers/${encodeURIComponent(input.server)}/invites`, { friend: input.friend })
        const value = result.invitation
        if (!value || typeof value !== "object" || !("sent" in value) || value.sent !== true || !("server" in value) || typeof value.server !== "string" || !("friend" in value) || typeof value.friend !== "string") throw new Error("Automation returned an invalid invitation result; do not retry automatically")
        output({ success: { invitation: { server: value.server, friend: value.friend, sent: true } } })
        return
      }
      let body: unknown
      if (kind === "bot") {
        const { CommunityBotCreateRequestSchema } = await import("@alook/shared")
        const BotInput = z.strictObject({
          ...CommunityBotCreateRequestSchema.omit({ runtime: true, image: true, greet: true }).shape,
          backendId: z.string().min(1).max(64),
        })
        const { backendId, ...bot } = parseInput(options.create!, BotInput)
        body = { ...bot, runtime: backendId }
      } else body = parseInput(options.create!, ServerInput)
      const { result } = await request(`/api/community/automation/${kind}s`, body)
      const resource = z.object({
        handle: z.string().max(128).refine(value => !value.startsWith("@") && Boolean(parseNameAndTag(value))),
        ...(kind === "server" ? { url: z.url() } : {}),
      }).safeParse(result[kind])
      if (!resource.success) throw new Error("Automation returned an invalid result; do not retry automatically")
      output({ success: { [kind]: resource.data } })
    })
  }
}
