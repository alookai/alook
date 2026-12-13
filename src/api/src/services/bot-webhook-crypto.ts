import {
  computeBotTriggerConnectionStatus,
  dispatchBotPrivateInboxEvent,
  type BotWebhookDelivery,
  type BotWebhookLastDelivery,
  type BotWebhookSummary,
  type Database,
  type StoredBotPrivateInboxEvent,
  type StoredBotPrivateInboxSummary,
  type StoredBotWebhook,
} from "@alook/shared"
import { pushBotEventToMachine } from "./bot-push"
import { broadcastBotAuditEvent } from "./bot-push-commands"
import type { ApiWsDoEnv } from "./ws-do-client"

const SECRET_VERSION = "v1"

export interface ApiWebhookSecretEnv {
  ENCRYPTION_KEY?: string
  BETTER_AUTH_SECRET?: string
}

export interface ApiBotTriggerMachineContext {
  machineName?: string | null
  machineOnline?: boolean | null
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function newBotWebhookToken(): string {
  return `bwh_${bytesToHex(crypto.getRandomValues(new Uint8Array(32)))}`
}

export function newBotWebhookSigningSecret(): string {
  return `whsec_${bytesToHex(crypto.getRandomValues(new Uint8Array(32)))}`
}

export async function hashBotWebhookToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return bytesToHex(new Uint8Array(digest))
}

async function deriveSecretKey(env: ApiWebhookSecretEnv): Promise<CryptoKey> {
  const master = env.ENCRYPTION_KEY || env.BETTER_AUTH_SECRET
  if (!master) {
    throw new Error("Webhook secret encryption key unavailable")
  }
  const keyMaterial = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`alook:bot-webhook-secret:v1:${master}`),
  )
  return crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ])
}

export async function encryptBotWebhookSecret(
  env: ApiWebhookSecretEnv,
  plaintext: string,
): Promise<string> {
  const key = await deriveSecretKey(env)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  )
  return `${SECRET_VERSION}:${bytesToHex(iv)}:${bytesToHex(new Uint8Array(encrypted))}`
}

export async function decryptBotWebhookSecret(
  env: ApiWebhookSecretEnv,
  encoded: string,
): Promise<string | null> {
  const parts = encoded.split(":")
  if (parts.length !== 3 || parts[0] !== SECRET_VERSION) return null
  const iv = hexToBytes(parts[1]!)
  const ciphertext = hexToBytes(parts[2]!)
  if (!iv || iv.length !== 12 || !ciphertext) return null
  try {
    const key = await deriveSecretKey(env)
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    )
    return new TextDecoder().decode(decrypted)
  } catch {
    return null
  }
}

export function buildBotWebhookUrl(req: Pick<Request, "url">, token: string): string {
  const origin = new URL(req.url).origin
  return `${origin}/api/webhooks/bot/${token}`
}

function toBotWebhookLastDelivery(
  row: StoredBotPrivateInboxSummary | StoredBotPrivateInboxEvent | null | undefined,
): BotWebhookLastDelivery | null {
  if (!row) return null
  return {
    id: row.id,
    direction: row.direction,
    senderId: row.senderId,
    senderLabel: row.senderLabel,
    chatLabel: row.chatLabel,
    status: row.status,
    eventType: row.eventType,
    summary: row.summary,
    lastError: row.lastError,
    createdAt: new Date(row.createdAtMs).toISOString(),
  }
}

export function toBotWebhookDelivery(row: StoredBotPrivateInboxEvent): BotWebhookDelivery {
  return {
    id: row.id,
    webhookId: row.sourceId,
    direction: row.direction,
    senderId: row.senderId,
    senderLabel: row.senderLabel,
    chatLabel: row.chatLabel,
    eventType: row.eventType,
    summary: row.summary,
    status: row.status,
    lastError: row.lastError,
    externalDeliveryId: row.dedupeKey,
    createdAt: new Date(row.createdAtMs).toISOString(),
    dispatchedAt: row.dispatchedAtMs !== null ? new Date(row.dispatchedAtMs).toISOString() : null,
  }
}

export function toBotWebhookSummary(
  row: StoredBotWebhook,
  lastDelivery?: StoredBotPrivateInboxSummary | StoredBotPrivateInboxEvent | null,
  machineContext?: ApiBotTriggerMachineContext,
): BotWebhookSummary {
  const hasSigningSecret = row.signingSecretEnc !== null
  const hasOutboundCredentials = row.outboundCredsEnc !== null
  const machineOnline =
    machineContext?.machineOnline !== undefined ? machineContext.machineOnline : null
  const connectionStatus = computeBotTriggerConnectionStatus({
    provider: row.provider,
    category: row.category,
    transport: row.transport,
    enabled: row.enabled,
    hasSigningSecret,
    hasOutboundCredentials,
    config: row.config,
    machineOnline,
  })
  const canShowPairing =
    row.category === "im"
    && row.transport === "cloud_webhook"
    && row.config.accessPolicy === "allowlist"
    && row.config.allowedSenders.length === 0
  const pairingExpiresAtMs = row.config.pairingExpiresAtMs ?? null
  const hasActivePairingCode =
    canShowPairing
    && Boolean(row.config.pairingCode)
    && (pairingExpiresAtMs === null || pairingExpiresAtMs > Date.now())
  return {
    id: row.id,
    botId: row.botUserId,
    name: row.name,
    provider: row.provider,
    category: row.category,
    transport: row.transport,
    connectionStatus,
    hasSigningSecret,
    hasOutboundCredentials,
    accessPolicy: row.config.accessPolicy,
    allowedSenders: row.config.allowedSenders,
    requireMentionInGroups: row.config.requireMentionInGroups,
    pairingCode: hasActivePairingCode ? (row.config.pairingCode ?? null) : null,
    pairingExpiresAt:
      canShowPairing && pairingExpiresAtMs ? new Date(pairingExpiresAtMs).toISOString() : null,
    botUsername: row.config.botUsername ?? null,
    botAccountLabel: row.config.botAccountLabel ?? null,
    region: row.config.region ?? null,
    feishuAppId: row.config.feishuAppId ?? null,
    machineName: machineContext?.machineName ?? null,
    machineOnline,
    daemonLastError: row.config.daemonLastError ?? null,
    eventFilter: row.eventFilter,
    instruction: row.instruction,
    enabled: row.enabled,
    lastTriggeredAt:
      row.lastTriggeredAtMs !== null ? new Date(row.lastTriggeredAtMs).toISOString() : null,
    createdAt: new Date(row.createdAtMs).toISOString(),
    updatedAt: new Date(row.updatedAtMs).toISOString(),
    lastDelivery: toBotWebhookLastDelivery(lastDelivery),
  }
}

export async function dispatchBotWebhookDelivery(
  db: Database,
  env: ApiWsDoEnv,
  delivery: StoredBotPrivateInboxEvent,
): Promise<{
  outcome: "dispatched" | "pending" | "failed"
  delivery: StoredBotPrivateInboxEvent
}> {
  const result = await dispatchBotPrivateInboxEvent(
    db,
    (machineId, command) => pushBotEventToMachine(env, machineId, command),
    delivery,
    {
      broadcastBotAuditEvent: (event) => broadcastBotAuditEvent(env, event),
    },
  )
  const outcome =
    result.outcome === "dispatched"
      ? "dispatched"
      : result.outcome === "pending"
        ? "pending"
        : "failed"
  return { outcome, delivery: result.event }
}
