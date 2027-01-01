import {
  createLogger,
  type EmailApproveSendCommand,
  type EmailApproveSendResultFrame,
  type EmailConnectCommand,
  type EmailConnectResultFrame,
  type ImConfigSyncCommand,
  type ImQrStartCommand,
  type ImStatusFrame,
} from "@alook/shared"
import {
  decryptBotWebhookSecret,
  encryptBotWebhookSecret,
  type ApiWebhookSecretEnv,
} from "./bot-webhook-crypto"
import { generateApiId } from "./member-dto"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-bot-im" })
const TELEGRAM_API_TIMEOUT_MS = 10_000

export type ApiOutboundImCreds =
  | { platform: "telegram"; botToken: string }
  | {
      platform: "feishu"
      appId: string
      appSecret: string
      verificationToken?: string | null
      encryptKey?: string | null
    }
  | { platform: "slack"; botToken: string }

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

export function newImPairingCode(): string {
  const bytes = new Uint32Array(1)
  crypto.getRandomValues(bytes)
  const code = 100_000 + (bytes[0]! % 900_000)
  return String(code)
}

export async function encryptOutboundImCreds(
  env: ApiWebhookSecretEnv,
  creds: ApiOutboundImCreds,
): Promise<string> {
  return encryptBotWebhookSecret(env, JSON.stringify(creds))
}

export async function decryptOutboundImCreds(
  env: ApiWebhookSecretEnv,
  encoded: string | null | undefined,
): Promise<ApiOutboundImCreds | null> {
  if (!encoded) return null
  const raw = await decryptBotWebhookSecret(env, encoded)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as ApiOutboundImCreds
    if (!parsed || typeof parsed !== "object" || typeof parsed.platform !== "string") return null
    return parsed
  } catch {
    return null
  }
}

export function newTelegramSecretToken(): string {
  return `tg_${generateApiId(32)}`
}

async function telegramApiCall<T extends { ok?: boolean; description?: string }>(
  botToken: string,
  method: string,
  init: RequestInit | undefined,
  label: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; json: T } | { ok: false; error: string }> {
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS)
      : undefined
  const res = await fetchImpl(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`,
    signal ? { ...init, signal: init?.signal ?? signal } : init,
  )
  const json = (await res.json().catch(() => null)) as T | null
  if (!res.ok || !json?.ok) {
    return { ok: false, error: json?.description || `Telegram ${label} failed (${res.status})` }
  }
  return { ok: true, json }
}

export async function registerTelegramWebhook(
  botToken: string,
  webhookUrl: string,
  secretToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; botUsername: string | null } | { ok: false; error: string }> {
  try {
    const me = await telegramApiCall<{
      ok?: boolean
      description?: string
      result?: { username?: string }
    }>(botToken, "getMe", undefined, "getMe", fetchImpl)
    if (!me.ok) return me
    const set = await telegramApiCall<{ ok?: boolean; description?: string }>(
      botToken,
      "setWebhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: secretToken,
          allowed_updates: ["message"],
        }),
      },
      "setWebhook",
      fetchImpl,
    )
    if (!set.ok) return set
    return { ok: true, botUsername: asString(me.json.result?.username) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Telegram API unreachable" }
  }
}

export async function deleteTelegramWebhook(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS)
        : undefined
    await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/deleteWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ drop_pending_updates: false }),
      ...(signal ? { signal } : {}),
    })
  } catch {
    // Best-effort cleanup on trigger deletion.
  }
}

async function wsDoImPost(
  env: ApiWsDoEnv,
  machineId: string,
  query: string,
  command: ImConfigSyncCommand | ImQrStartCommand | EmailConnectCommand | EmailApproveSendCommand,
): Promise<Response> {
  return wsDoFetch(
    env,
    `/community-machine/by-id/${encodeURIComponent(machineId)}/im${query}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(command),
    },
    { label: machineId, type: command.type },
  )
}

export async function checkMachineEmailOAuthCapability(
  env: ApiWsDoEnv,
  machineId: string | null | undefined,
): Promise<"supported" | "offline" | "unsupported"> {
  if (!machineId) return "offline"
  try {
    const res = await wsDoFetch(
      env, `/community-machine/by-id/${encodeURIComponent(machineId)}/capabilities`,
      { method: "GET" }, { label: machineId, type: "machine:capabilities" },
    )
    if (res.status === 404 || res.status === 400) return "unsupported"
    if (!res.ok) return "offline"
    const data = (await res.json().catch(() => null)) as { online?: unknown; emailOAuth?: unknown } | null
    if (data?.emailOAuth === true) return "supported"
    return data?.online === false ? "offline" : "unsupported"
  } catch {
    return "offline"
  }
}

export async function pushImConfigSyncToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  command: ImConfigSyncCommand,
): Promise<{ sent: number; unsupported: number }> {
  try {
    const res = await wsDoImPost(env, machineId, "", command)
    if (!res.ok) return { sent: 0, unsupported: 0 }
    const data = (await res.json()) as { sent?: number; unsupported?: number }
    return { sent: data.sent ?? 0, unsupported: data.unsupported ?? 0 }
  } catch (err) {
    log.warn("im:config_sync push failed", { machineId, err: String(err) })
    return { sent: 0, unsupported: 0 }
  }
}

type MachineImWaitResult<TFrame> =
  | { ok: true; frame: TFrame }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" | "unavailable" }

async function waitForMachineImCommand<TFrame>(
  env: ApiWsDoEnv,
  machineId: string,
  command: ImQrStartCommand | EmailConnectCommand | EmailApproveSendCommand,
  label: string,
  includeErrorDetail = false,
): Promise<MachineImWaitResult<TFrame>> {
  try {
    const res = await wsDoImPost(env, machineId, "?wait=1", command)
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean
      code?: "machine_offline" | "unsupported" | "timeout"
      frame?: TFrame
    } | null
    if (res.ok && data?.ok && data.frame) return { ok: true, frame: data.frame }
    return { ok: false, code: data?.code ?? "unavailable" }
  } catch (err) {
    log.warn(`${label} push failed`, includeErrorDetail ? { machineId, err: String(err) } : { machineId })
    return { ok: false, code: "unavailable" }
  }
}

export const startImQrLoginOnMachine = (
  env: ApiWsDoEnv,
  machineId: string,
  command: ImQrStartCommand,
): Promise<MachineImWaitResult<ImStatusFrame>> =>
  waitForMachineImCommand<ImStatusFrame>(env, machineId, command, "im:qr_start", true)

export const connectEmailOnMachine = (
  env: ApiWsDoEnv,
  machineId: string,
  command: EmailConnectCommand,
): Promise<MachineImWaitResult<EmailConnectResultFrame>> =>
  waitForMachineImCommand<EmailConnectResultFrame>(env, machineId, command, "email:connect")

export const approveEmailSendOnMachine = (
  env: ApiWsDoEnv,
  machineId: string,
  command: EmailApproveSendCommand,
): Promise<MachineImWaitResult<EmailApproveSendResultFrame>> =>
  waitForMachineImCommand<EmailApproveSendResultFrame>(env, machineId, command, "email:approve_send")

export async function fetchImQrStatusFromMachine(
  env: ApiWsDoEnv,
  machineId: string,
  triggerId: string,
): Promise<{
  qrStatus: "idle" | "pending" | "scanned" | "confirmed" | "expired" | "error"
  sessionId: string | null
  qrUrl: string | null
  expiresAt: string | null
  botAccountLabel: string | null
  error: string | null
} | null> {
  try {
    const res = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/im-qr-status?triggerId=${encodeURIComponent(triggerId)}`,
      { method: "GET" },
      { label: machineId, type: "im:qr_status" },
    )
    if (!res.ok) return null
    const data = (await res.json().catch(() => null)) as {
      state?: {
        qrStatus: "idle" | "pending" | "scanned" | "confirmed" | "expired" | "error"
        sessionId: string | null
        qrUrl: string | null
        expiresAt: string | null
        botAccountLabel: string | null
        error: string | null
      } | null
    } | null
    return data?.state ?? null
  } catch {
    return null
  }
}
