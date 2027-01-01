import {
  BOT_IM_PAIRING_CODE_TTL_MS,
  BOT_WEBHOOK_MAX_PER_BOT,
  BOT_WEBHOOK_PROVIDER_META,
  DEFAULT_BOT_IM_CONFIG,
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_READ_SCOPE,
  DEFAULT_EMAIL_REPLY_MODE,
  mapReplyModeToOutboundPolicy,
  defaultBotImAccessPolicy,
  isFeishuFamilyProvider,
  normalizeStrictEmailAddress,
  resolveFeishuRegion,
  type BotDaemonTriggerProvider,
  type BotImConfig,
  type BotWebhookCreateInput,
  type BotWebhookSummary,
  type BotWebhookUpdateInput,
  type StoredBotWebhook,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import type { ApiCommunityActor } from "../types"
import {
  checkMachineEmailOAuthCapability,
  decryptOutboundImCreds,
  deleteTelegramWebhook,
  encryptOutboundImCreds,
  newImPairingCode,
  newTelegramSecretToken,
  pushImConfigSyncToMachine,
  registerTelegramWebhook,
  type ApiOutboundImCreds,
} from "./bot-im-control"
import {
  buildBotWebhookUrl,
  encryptBotWebhookSecret,
  hashBotWebhookToken,
  newBotWebhookSigningSecret,
  newBotWebhookToken,
  toBotWebhookSummary,
  type ApiBotTriggerMachineContext,
  type ApiWebhookSecretEnv,
} from "./bot-webhook-crypto"
import type { ApiWsDoEnv } from "./ws-do-client"

export type ApiWebhookMutationEnv = ApiWsDoEnv & ApiWebhookSecretEnv & {
  GOOGLE_GMAIL_CLIENT_ID?: string
  GOOGLE_GMAIL_CLIENT_SECRET?: string
}

export const isGmailOAuthConfigured = (
  env: Pick<ApiWebhookMutationEnv, "GOOGLE_GMAIL_CLIENT_ID" | "GOOGLE_GMAIL_CLIENT_SECRET">,
): boolean => Boolean(env.GOOGLE_GMAIL_CLIENT_ID?.trim() && env.GOOGLE_GMAIL_CLIENT_SECRET?.trim())

export interface ApiOwnedTriggerBot {
  id: string
  machineId: string | null
}

export async function resolveBotTriggerTarget(
  db: Database,
  actor: ApiCommunityActor,
  rawBotId: string,
): Promise<
  | { ok: true; ownerUserId: string; botId: string; bot: ApiOwnedTriggerBot }
  | { ok: false; status: 403 | 404; error: string }
> {
  if (actor.kind === "bot" && rawBotId !== "me") {
    return { ok: false, status: 403, error: "Bots can only access their own triggers" }
  }
  const ownerUserId = actor.kind === "bot" ? actor.ownerUserId : actor.userId
  const botId = actor.kind === "bot" ? actor.userId : rawBotId
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ownerUserId)
  if (!bot) return { ok: false, status: 404, error: "bot not found" }
  return {
    ok: true,
    ownerUserId,
    botId,
    bot: { id: bot.id, machineId: bot.machineId ?? null },
  }
}

export async function getBotMachineContext(
  db: Database,
  ownerUserId: string,
  machineId: string | null | undefined,
): Promise<ApiBotTriggerMachineContext> {
  if (!machineId) return { machineName: null, machineOnline: null }
  const machine = await queries.communityMachine.getMachineByIdForUser(db, ownerUserId, machineId)
  if (!machine) return { machineName: null, machineOnline: null }
  return {
    machineName: machine.displayName || machine.hostname || null,
    machineOnline: machine.status === "online",
  }
}

function isDaemonTriggerProvider(provider: string): provider is BotDaemonTriggerProvider {
  return provider === "wechat" || provider === "gmail"
}

function normalizeEmailAllowedSenders(
  senders: readonly string[],
): { ok: true; senders: string[] } | { ok: false; error: string } {
  const out: string[] = []
  for (const raw of senders) {
    const normalized = normalizeStrictEmailAddress(raw)
    if (!normalized) {
      return { ok: false, error: "Allowed senders must be valid email addresses." }
    }
    if (!out.includes(normalized)) out.push(normalized)
  }
  return { ok: true, senders: out }
}

type EncryptResult = { ok: true; encrypted: string } | { ok: false; status: 503; error: string }

async function encryptOrFail(encrypt: () => Promise<string>, error: string): Promise<EncryptResult> {
  try {
    return { ok: true, encrypted: await encrypt() }
  } catch {
    return { ok: false, status: 503, error }
  }
}

const encryptSecretOrFail = (
  env: ApiWebhookSecretEnv,
  secret: string,
  error = "webhook signing secret service unavailable",
) => encryptOrFail(() => encryptBotWebhookSecret(env, secret), error)

const encryptOutboundCredsOrFail = (env: ApiWebhookSecretEnv, creds: ApiOutboundImCreds) =>
  encryptOrFail(() => encryptOutboundImCreds(env, creds), "credential encryption service unavailable")

async function rotateWebhookToken() {
  const token = newBotWebhookToken()
  return { token, tokenHash: await hashBotWebhookToken(token) }
}

async function generateAndEncryptSigningSecret(env: ApiWebhookSecretEnv) {
  const secret = newBotWebhookSigningSecret()
  const enc = await encryptSecretOrFail(env, secret)
  if (!enc.ok) return enc
  return { ok: true as const, secret, encrypted: enc.encrypted }
}

function issuePairingCode(config: BotImConfig): void {
  config.pairingCode = newImPairingCode()
  config.pairingExpiresAtMs = Date.now() + BOT_IM_PAIRING_CODE_TTL_MS
}

function deriveEmailAccessPolicy(readScope: BotImConfig["readScope"]): BotImConfig["accessPolicy"] {
  return (readScope ?? DEFAULT_EMAIL_READ_SCOPE) === "folder" ? "anyone" : "allowlist"
}

function assignDefined<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): boolean {
  if (value === undefined) return false
  target[key] = value
  return true
}

async function pushDaemonImDelta(
  env: ApiWsDoEnv,
  machineId: string | null | undefined,
  botId: string,
  webhook: StoredBotWebhook,
  fields: Omit<Parameters<typeof pushImConfigSyncToMachine>[2], "type" | "botId" | "triggerId" | "provider">,
): Promise<void> {
  if (!machineId || webhook.transport !== "daemon_poll" || !isDaemonTriggerProvider(webhook.provider)) {
    return
  }
  await pushImConfigSyncToMachine(env, machineId, {
    type: "im:config_sync",
    botId,
    triggerId: webhook.id,
    provider: webhook.provider,
    ...fields,
  })
}

async function syncBotTriggerToMachine(
  env: ApiWsDoEnv,
  botId: string,
  machineId: string | null,
  webhook: StoredBotWebhook,
  ownerAuth?: OwnerAuthEnvelope,
): Promise<void> {
  await pushDaemonImDelta(env, machineId, botId, webhook, {
    action: "upsert",
    enabled: webhook.enabled,
    name: webhook.name,
    accessPolicy: webhook.config.accessPolicy,
    allowedSenders: webhook.config.allowedSenders,
    instruction: webhook.instruction,
    ...(webhook.category === "email"
      ? {
          accountEmail: webhook.config.accountEmail ?? null,
          folderOrLabel: webhook.config.folderOrLabel ?? DEFAULT_EMAIL_FOLDER_OR_LABEL,
          outboundPolicy: mapReplyModeToOutboundPolicy(
            webhook.config.replyMode ?? DEFAULT_EMAIL_REPLY_MODE,
            webhook.config.outboundPolicy,
          ),
          ...(webhook.config.replyMode && webhook.config.replyMode !== DEFAULT_EMAIL_REPLY_MODE
            ? { replyMode: webhook.config.replyMode }
            : {}),
          readScope: webhook.config.readScope ?? DEFAULT_EMAIL_READ_SCOPE,
        }
      : {}),
    ...(ownerAuth ? { ownerAuth } : {}),
  })
}

function checkWebhookSecretFlags(
  meta: { category: string; secretMode?: string; label: string },
  body: {
    requireSecret?: boolean
    signingSecret?: string | null
    payloadFilter?: unknown
    coalesce?: unknown
    accessPolicy?: unknown
    allowedSenders?: unknown
    requireMentionInGroups?: unknown
  },
): string | null {
  if (meta.category !== "webhook") {
    if (body.payloadFilter != null || body.coalesce != null) {
      return "Payload filters and coalescing are only supported on webhook triggers"
    }
    return null
  }
  if (
    body.accessPolicy !== undefined
    || body.allowedSenders !== undefined
    || body.requireMentionInGroups !== undefined
  ) {
    return "IM access settings are only supported on IM triggers"
  }
  if (meta.secretMode !== "optional" && body.requireSecret === false) {
    return `${meta.label} webhooks require a signing secret`
  }
  if (meta.secretMode === "generated" && body.signingSecret !== undefined) {
    return `${meta.label} webhooks use a generated signing secret`
  }
  return null
}

function buildValidatedFeishuCreds(
  label: string,
  appId: string,
  appSecret: string,
  verificationToken: string | null,
  encryptKey: string | null,
): { ok: true; creds: ApiOutboundImCreds } | { ok: false; status: 400; error: string } {
  if (!appId || !appSecret) {
    return { ok: false, status: 400, error: `${label} App ID and App Secret are required` }
  }
  if (!verificationToken && !encryptKey) {
    return { ok: false, status: 400, error: `${label} Encrypt Key or Verification Token is required` }
  }
  if (encryptKey && !verificationToken) {
    return { ok: false, status: 400, error: `${label} Verification Token is required when Encrypt Key is configured` }
  }
  return {
    ok: true,
    creds: { platform: "feishu", appId, appSecret, verificationToken, encryptKey },
  }
}

async function checkEmailReplyModeCapability(
  env: ApiWebhookMutationEnv, category: string, machineId: string | null, replyMode: BotImConfig["replyMode"],
): Promise<{ ok: false; status: 400 | 409; error: string } | null> {
  if (category !== "email" || !replyMode || replyMode === DEFAULT_EMAIL_REPLY_MODE) return null
  if (!isGmailOAuthConfigured(env)) {
    return { ok: false, status: 400, error: "Gmail reply modes are not enabled yet." }
  }
  const cap = await checkMachineEmailOAuthCapability(env, machineId)
  if (cap === "supported") return null
  return {
    ok: false,
    status: 409,
    error: cap === "offline"
      ? "This computer is offline."
      : "Update Alook on this computer to use this reply mode.",
  }
}

export async function executeCreateBotWebhook(
  env: ApiWebhookMutationEnv,
  db: Database,
  req: Pick<Request, "url">,
  ownerUserId: string,
  bot: ApiOwnedTriggerBot,
  body: BotWebhookCreateInput,
  options?: { includeEmailMeta?: boolean },
): Promise<
  | { ok: true; webhook: BotWebhookSummary; webhookUrl?: string; signingSecret: string | null }
  | { ok: false; status: 400 | 409 | 503; error: string }
> {
  const meta = BOT_WEBHOOK_PROVIDER_META[body.provider]
  const secretErr = checkWebhookSecretFlags(meta, body)
  if (secretErr) return { ok: false, status: 400, error: secretErr }
  const capErr = await checkEmailReplyModeCapability(env, meta.category, bot.machineId, body.replyMode)
  if (capErr) return capErr

  const { token: rawToken, tokenHash } = await rotateWebhookToken()
  const webhookUrl =
    meta.transport === "cloud_webhook" ? buildBotWebhookUrl(req, rawToken) : undefined

  let returnedSigningSecret: string | null = null
  let secretToEncrypt: string | null = null
  let outboundCreds: ApiOutboundImCreds | null = null
  const config: BotImConfig = {
    ...DEFAULT_BOT_IM_CONFIG,
    accessPolicy: body.accessPolicy ?? defaultBotImAccessPolicy(body.provider),
    allowedSenders: body.allowedSenders ?? [],
    requireMentionInGroups: meta.supportsGroups ? (body.requireMentionInGroups ?? true) : false,
  }
  if (meta.category === "email") {
    const checked = normalizeEmailAllowedSenders(config.allowedSenders)
    if (!checked.ok) return { ok: false, status: 400, error: checked.error }
    config.allowedSenders = checked.senders
    config.accountEmail = body.accountEmail ?? null
    config.folderOrLabel = body.folderOrLabel ?? DEFAULT_EMAIL_FOLDER_OR_LABEL
    config.replyMode = body.replyMode ?? DEFAULT_EMAIL_REPLY_MODE
    config.outboundPolicy = mapReplyModeToOutboundPolicy(config.replyMode, body.outboundPolicy)
    config.readScope = body.readScope ?? DEFAULT_EMAIL_READ_SCOPE
    config.accessPolicy = deriveEmailAccessPolicy(config.readScope)
    config.requireMentionInGroups = false
  }
  if (
    meta.category === "im"
    && meta.transport === "cloud_webhook"
    && config.accessPolicy === "allowlist"
    && config.allowedSenders.length === 0
  ) {
    issuePairingCode(config)
  }

  if (body.provider === "telegram") {
    const botToken = body.botToken?.trim()
    if (!botToken) return { ok: false, status: 400, error: "Telegram Bot Token is required" }
    const secretToken = newTelegramSecretToken()
    const registered = await registerTelegramWebhook(botToken, webhookUrl!, secretToken)
    if (!registered.ok) return { ok: false, status: 400, error: registered.error }
    secretToEncrypt = secretToken
    outboundCreds = { platform: "telegram", botToken }
    config.botUsername = registered.botUsername
  } else if (isFeishuFamilyProvider(body.provider)) {
    const validated = buildValidatedFeishuCreds(
      meta.label,
      body.feishuAppId?.trim() ?? "",
      body.feishuAppSecret?.trim() ?? "",
      body.feishuVerificationToken?.trim() || null,
      body.feishuEncryptKey?.trim() || null,
    )
    if (!validated.ok) return validated
    config.region = resolveFeishuRegion(body.provider, body.feishuRegion)
    config.feishuAppId = body.feishuAppId!.trim()
    outboundCreds = validated.creds
  } else if (body.provider === "slack") {
    const signingSecret = body.signingSecret?.trim()
    const botToken = body.botToken?.trim()
    if (!signingSecret) {
      return { ok: false, status: 400, error: "Slack Signing Secret is required" }
    }
    if (!botToken || !botToken.startsWith("xoxb-")) {
      return {
        ok: false,
        status: 400,
        error: "Slack Bot User OAuth Token (xoxb-...) is required",
      }
    }
    secretToEncrypt = signingSecret
    outboundCreds = { platform: "slack", botToken }
  } else if (body.provider === "wechat") {
    config.daemonStatus = "scan_required"
    config.requireMentionInGroups = false
  } else if (
    meta.secretMode === "generated"
    || (meta.secretMode === "optional" && body.signingSecret === undefined && body.requireSecret === true)
  ) {
    returnedSigningSecret = newBotWebhookSigningSecret()
    secretToEncrypt = returnedSigningSecret
  } else if (
    (meta.secretMode === "external" || meta.secretMode === "optional")
    && body.signingSecret !== undefined
  ) {
    secretToEncrypt = body.signingSecret
  }

  let signingSecretEnc: string | null = null
  if (secretToEncrypt) {
    const enc = await encryptSecretOrFail(env, secretToEncrypt)
    if (!enc.ok) return enc
    signingSecretEnc = enc.encrypted
  }

  let outboundCredsEnc: string | null = null
  if (outboundCreds) {
    const enc = await encryptOutboundCredsOrFail(env, outboundCreds)
    if (!enc.ok) return enc
    outboundCredsEnc = enc.encrypted
  }

  const created = await queries.communityBotWebhook.createBotWebhook(db, {
    ownerUserId,
    botUserId: bot.id,
    name: body.name,
    provider: body.provider,
    category: meta.category,
    transport: meta.transport,
    tokenHash,
    signingSecretEnc,
    config: meta.category === "im" || meta.category === "email" ? config : null,
    outboundCredsEnc,
    eventFilter: body.eventFilter ?? null,
    payloadFilter: meta.category === "webhook" ? (body.payloadFilter ?? null) : null,
    coalesce: meta.category === "webhook" ? (body.coalesce ?? null) : null,
    instruction: body.instruction,
  })

  if (!created.ok) {
    return {
      ok: false,
      status: 400,
      error: `maximum of ${BOT_WEBHOOK_MAX_PER_BOT} webhooks per bot reached`,
    }
  }

  await syncBotTriggerToMachine(env, bot.id, bot.machineId, created.webhook, body.ownerAuth)

  const machineContext = await getBotMachineContext(db, ownerUserId, bot.machineId)
  return {
    ok: true,
    webhook: toBotWebhookSummary(created.webhook, null, machineContext, options),
    ...(webhookUrl !== undefined ? { webhookUrl } : {}),
    signingSecret: returnedSigningSecret,
  }
}

export async function executeUpdateBotWebhook(
  env: ApiWebhookMutationEnv,
  db: Database,
  req: Pick<Request, "url">,
  ownerUserId: string,
  bot: ApiOwnedTriggerBot,
  webhookId: string,
  body: BotWebhookUpdateInput,
  options?: { includeEmailMeta?: boolean },
): Promise<
  | { ok: true; webhook: BotWebhookSummary; webhookUrl?: string; signingSecret?: string | null }
  | { ok: false; status: 400 | 404 | 409 | 503; error: string }
> {
  const existing = await queries.communityBotWebhook.getBotWebhookById(db, ownerUserId, bot.id, webhookId)
  if (!existing) return { ok: false, status: 404, error: "webhook not found" }

  const meta = BOT_WEBHOOK_PROVIDER_META[existing.provider]
  const secretErr = checkWebhookSecretFlags(meta, body)
  if (secretErr) return { ok: false, status: 400, error: secretErr }
  if (body.replyMode !== existing.config.replyMode) {
    const capErr = await checkEmailReplyModeCapability(env, meta.category, bot.machineId, body.replyMode)
    if (capErr) return capErr
  }

  let newToken: string | undefined
  let newTokenHash: string | undefined
  let returnedSigningSecret: string | null | undefined
  let nextSigningSecretEnc: string | null | undefined
  let nextOutboundCredsEnc: string | null | undefined

  const nextConfig: BotImConfig = { ...existing.config }
  let hasConfig = false
  if (meta.category === "im" || meta.category === "email") {
    if (assignDefined(nextConfig, "accessPolicy", body.accessPolicy)) hasConfig = true
    if (body.allowedSenders !== undefined) {
      if (meta.category === "email") {
        const checked = normalizeEmailAllowedSenders(body.allowedSenders)
        if (!checked.ok) return { ok: false, status: 400, error: checked.error }
        nextConfig.allowedSenders = checked.senders
      } else {
        nextConfig.allowedSenders = body.allowedSenders
      }
      hasConfig = true
    }
    if (meta.supportsGroups && assignDefined(nextConfig, "requireMentionInGroups", body.requireMentionInGroups)) {
      hasConfig = true
    }
  }
  if (meta.category === "email") {
    if (assignDefined(nextConfig, "accountEmail", body.accountEmail)) hasConfig = true
    if (assignDefined(nextConfig, "folderOrLabel", body.folderOrLabel)) hasConfig = true
    if (assignDefined(nextConfig, "replyMode", body.replyMode)) hasConfig = true
    if (assignDefined(nextConfig, "outboundPolicy", body.outboundPolicy)) hasConfig = true
    const effectiveReplyMode = nextConfig.replyMode ?? DEFAULT_EMAIL_REPLY_MODE
    const enforcedOutbound = mapReplyModeToOutboundPolicy(effectiveReplyMode, nextConfig.outboundPolicy)
    if (nextConfig.outboundPolicy !== enforcedOutbound) {
      nextConfig.outboundPolicy = enforcedOutbound
      hasConfig = true
    }
    if (assignDefined(nextConfig, "readScope", body.readScope)) hasConfig = true
    const derivedPolicy = deriveEmailAccessPolicy(nextConfig.readScope)
    if (nextConfig.accessPolicy !== derivedPolicy) {
      nextConfig.accessPolicy = derivedPolicy
      hasConfig = true
    }
  }
  if (meta.category === "im" && meta.transport === "cloud_webhook") {
    const canPair =
      nextConfig.accessPolicy === "allowlist" && nextConfig.allowedSenders.length === 0
    if (!canPair) {
      if (nextConfig.pairingCode || nextConfig.pairingExpiresAtMs) {
        nextConfig.pairingCode = null
        nextConfig.pairingExpiresAtMs = null
        hasConfig = true
      }
    } else if (body.regeneratePairingCode === true || (hasConfig && !nextConfig.pairingCode)) {
      issuePairingCode(nextConfig)
      hasConfig = true
    }
  }

  if (existing.provider === "telegram") {
    const needReregister = body.botToken !== undefined || body.rotateCredentials === true
    if (needReregister) {
      const existingCreds = await decryptOutboundImCreds(env, existing.outboundCredsEnc)
      const botToken =
        body.botToken?.trim()
        ?? (existingCreds?.platform === "telegram" ? existingCreds.botToken : null)
      if (!botToken) return { ok: false, status: 400, error: "Telegram Bot Token is required" }
      ;({ token: newToken, tokenHash: newTokenHash } = await rotateWebhookToken())
      const secretToken = newTelegramSecretToken()
      const registered = await registerTelegramWebhook(
        botToken,
        buildBotWebhookUrl(req, newToken),
        secretToken,
      )
      if (!registered.ok) return { ok: false, status: 400, error: registered.error }
      const secretEnc = await encryptSecretOrFail(env, secretToken, "credential encryption service unavailable")
      if (!secretEnc.ok) return secretEnc
      const credsEnc = await encryptOutboundCredsOrFail(env, {
        platform: "telegram",
        botToken,
      })
      if (!credsEnc.ok) return credsEnc
      nextSigningSecretEnc = secretEnc.encrypted
      nextOutboundCredsEnc = credsEnc.encrypted
      nextConfig.botUsername = registered.botUsername
      hasConfig = true
    }
  } else if (isFeishuFamilyProvider(existing.provider)) {
    if (existing.provider === "lark") {
      if (nextConfig.region !== "global") {
        nextConfig.region = "global"
        hasConfig = true
      }
    } else if (assignDefined(nextConfig, "region", body.feishuRegion)) {
      hasConfig = true
    }
    if (assignDefined(nextConfig, "feishuAppId", body.feishuAppId)) hasConfig = true
    const updatingCreds =
      body.feishuAppId !== undefined
      || body.feishuAppSecret !== undefined
      || body.feishuVerificationToken !== undefined
      || body.feishuEncryptKey !== undefined
    if (updatingCreds) {
      const existingCreds = await decryptOutboundImCreds(env, existing.outboundCredsEnc)
      const prevFeishu = existingCreds?.platform === "feishu" ? existingCreds : null
      const appId =
        body.feishuAppId?.trim() ?? prevFeishu?.appId ?? existing.config.feishuAppId ?? ""
      const appSecret = body.feishuAppSecret?.trim() ?? prevFeishu?.appSecret ?? ""
      const verificationToken =
        body.feishuVerificationToken !== undefined
          ? body.feishuVerificationToken.trim() || null
          : (prevFeishu?.verificationToken ?? null)
      const encryptKey =
        body.feishuEncryptKey !== undefined
          ? body.feishuEncryptKey.trim() || null
          : (prevFeishu?.encryptKey ?? null)
      const validated = buildValidatedFeishuCreds(
        meta.label,
        appId,
        appSecret,
        verificationToken,
        encryptKey,
      )
      if (!validated.ok) return validated
      const credsEnc = await encryptOutboundCredsOrFail(env, validated.creds)
      if (!credsEnc.ok) return credsEnc
      nextOutboundCredsEnc = credsEnc.encrypted
      const credsChanged =
        appId !== (prevFeishu?.appId ?? existing.config.feishuAppId ?? "")
        || appSecret !== (prevFeishu?.appSecret ?? "")
        || encryptKey !== (prevFeishu?.encryptKey ?? null)
        || verificationToken !== (prevFeishu?.verificationToken ?? null)
      if (credsChanged) {
        nextConfig.feishuVerifiedAtMs = null
        hasConfig = true
      }
    }
    if (body.feishuRegion !== undefined && body.feishuRegion !== existing.config.region) {
      nextConfig.feishuVerifiedAtMs = null
      hasConfig = true
    }
    if (body.rotateCredentials === true) {
      ;({ token: newToken, tokenHash: newTokenHash } = await rotateWebhookToken())
      nextConfig.feishuVerifiedAtMs = null
      hasConfig = true
    }
  } else if (existing.provider === "slack") {
    if (body.signingSecret !== undefined) {
      const enc = await encryptSecretOrFail(env, body.signingSecret)
      if (!enc.ok) return enc
      nextSigningSecretEnc = enc.encrypted
    }
    if (body.botToken !== undefined) {
      const token = body.botToken.trim()
      if (!token.startsWith("xoxb-")) {
        return {
          ok: false,
          status: 400,
          error: "Slack Bot User OAuth Token must start with xoxb-",
        }
      }
      const credsEnc = await encryptOutboundCredsOrFail(env, {
        platform: "slack",
        botToken: token,
      })
      if (!credsEnc.ok) return credsEnc
      nextOutboundCredsEnc = credsEnc.encrypted
    }
    if (body.rotateCredentials === true) {
      ;({ token: newToken, tokenHash: newTokenHash } = await rotateWebhookToken())
    }
  } else if (existing.category === "email") {
    if (body.signingSecret !== undefined || body.rotateCredentials === true) {
      return {
        ok: false,
        status: 400,
        error: "Email triggers do not support signing secrets or credential rotation here.",
      }
    }
  } else if (existing.provider === "wechat") {
    if (body.signingSecret !== undefined || body.rotateCredentials === true) {
      return {
        ok: false,
        status: 400,
        error: "WeChat triggers do not support signing secrets or credential rotation here.",
      }
    }
  } else {
    if (body.signingSecret !== undefined) {
      const enc = await encryptSecretOrFail(env, body.signingSecret)
      if (!enc.ok) return enc
      nextSigningSecretEnc = enc.encrypted
    }

    let secretAction: "generate" | "clear" | null = null
    if (body.rotateCredentials === true) {
      ;({ token: newToken, tokenHash: newTokenHash } = await rotateWebhookToken())
      if (meta.secretMode === "generated") {
        secretAction = "generate"
      } else if (meta.secretMode === "optional" && body.signingSecret === undefined) {
        const shouldHaveSecret = body.requireSecret ?? (existing.signingSecretEnc !== null)
        secretAction = shouldHaveSecret ? "generate" : "clear"
      }
    } else if (
      meta.secretMode === "optional"
      && body.requireSecret !== undefined
      && body.signingSecret === undefined
    ) {
      if (body.requireSecret && existing.signingSecretEnc === null) secretAction = "generate"
      else if (!body.requireSecret && existing.signingSecretEnc !== null) secretAction = "clear"
    }

    if (secretAction === "generate") {
      const generated = await generateAndEncryptSigningSecret(env)
      if (!generated.ok) return generated
      returnedSigningSecret = generated.secret
      nextSigningSecretEnc = generated.encrypted
    } else if (secretAction === "clear") {
      returnedSigningSecret = null
      nextSigningSecretEnc = null
    }
  }

  const hasRuntimeConfig =
    meta.category === "webhook"
    && (body.payloadFilter !== undefined || body.coalesce !== undefined)
  const nextRuntimeConfig = hasRuntimeConfig
    ? {
        payloadFilter:
          body.payloadFilter !== undefined ? body.payloadFilter : existing.payloadFilter,
        coalesce: body.coalesce !== undefined ? body.coalesce : existing.coalesce,
      }
    : undefined

  const accessNarrowed =
    meta.category === "im"
    && meta.transport === "cloud_webhook"
    && (
      (existing.config.accessPolicy === "anyone" && nextConfig.accessPolicy === "allowlist")
      || (
        nextConfig.accessPolicy === "allowlist"
        && existing.config.allowedSenders.some((sender) => {
          const norm = sender.trim().replace(/^@/, "").toLowerCase()
          return (
            norm.length > 0
            && !nextConfig.allowedSenders.some(
              (next) => next.trim().replace(/^@/, "").toLowerCase() === norm,
            )
          )
        })
      )
    )

  const updated = await queries.communityBotWebhook.updateBotWebhook(
    db,
    ownerUserId,
    bot.id,
    webhookId,
    {
      name: body.name,
      enabled: body.enabled,
      eventFilter: body.eventFilter,
      hasEventFilter: body.eventFilter !== undefined,
      instruction: body.instruction,
      tokenHash: newTokenHash,
      signingSecretEnc: nextSigningSecretEnc,
      hasSigningSecretEnc: nextSigningSecretEnc !== undefined,
      config: hasConfig ? nextConfig : undefined,
      hasConfig,
      runtimeConfig: nextRuntimeConfig,
      hasRuntimeConfig,
      outboundCredsEnc: nextOutboundCredsEnc,
      hasOutboundCredsEnc: nextOutboundCredsEnc !== undefined,
    },
  )
  if (!updated) return { ok: false, status: 404, error: "webhook not found" }

  if (accessNarrowed) {
    await queries.communityBotWebhook.deleteBotImReplyRefsByTrigger(db, webhookId)
  }

  const isToggleOnly = body.enabled !== undefined
    && Object.keys(body).every(
      (k) => k === "enabled" || k === "ownerAuth" || (body as Record<string, unknown>)[k] === undefined,
    )
  if (isToggleOnly) {
    await pushDaemonImDelta(env, bot.machineId, bot.id, updated, {
      action: "set_enabled",
      enabled: updated.enabled,
      ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
    })
  } else {
    await syncBotTriggerToMachine(env, bot.id, bot.machineId, updated, body.ownerAuth)
  }

  const [lastDelivery, machineContext] = await Promise.all([
    queries.communityBotWebhook.getLatestDeliveryForWebhook(db, webhookId),
    getBotMachineContext(db, ownerUserId, bot.machineId),
  ])

  const result: {
    ok: true
    webhook: BotWebhookSummary
    webhookUrl?: string
    signingSecret?: string | null
  } = {
    ok: true,
    webhook: toBotWebhookSummary(updated, lastDelivery, machineContext, options),
  }

  if (
    newToken !== undefined
    && updated.provider !== "telegram"
    && updated.transport === "cloud_webhook"
  ) {
    result.webhookUrl = buildBotWebhookUrl(req, newToken)
    result.signingSecret = returnedSigningSecret ?? null
  } else if (returnedSigningSecret !== undefined) {
    result.signingSecret = returnedSigningSecret
  }

  return result
}

export async function executeDeleteBotWebhook(
  env: ApiWebhookMutationEnv,
  db: Database,
  ownerUserId: string,
  bot: ApiOwnedTriggerBot | null,
  botId: string,
  webhookId: string,
  ownerAuth?: OwnerAuthEnvelope,
): Promise<
  | { ok: true; existing: StoredBotWebhook }
  | { ok: false; status: 404; error: string }
> {
  const existing = await queries.communityBotWebhook.getBotWebhookById(
    db,
    ownerUserId,
    botId,
    webhookId,
  )
  if (!existing) return { ok: false, status: 404, error: "webhook not found" }

  const deleted = await queries.communityBotWebhook.deleteBotWebhook(
    db,
    ownerUserId,
    botId,
    webhookId,
  )
  if (!deleted) return { ok: false, status: 404, error: "webhook not found" }

  if (existing.provider === "telegram" && existing.outboundCredsEnc) {
    const creds = await decryptOutboundImCreds(env, existing.outboundCredsEnc)
    if (creds?.platform === "telegram") {
      await deleteTelegramWebhook(creds.botToken)
    }
  } else {
    await pushDaemonImDelta(env, bot?.machineId, botId, existing, {
      action: "delete",
      ...(ownerAuth ? { ownerAuth } : {}),
    })
  }

  return { ok: true, existing }
}

export async function executeAllowBotImSender(
  env: ApiWsDoEnv,
  db: Database,
  ownerUserId: string,
  bot: ApiOwnedTriggerBot,
  webhookId: string,
  senderId: string,
  ownerAuth?: OwnerAuthEnvelope,
  options?: { includeEmailMeta?: boolean },
): Promise<
  | { ok: true; webhook: BotWebhookSummary; added: boolean }
  | { ok: false; status: 400 | 404; error: string }
> {
  const result = await queries.communityBotWebhook.allowBotImTriggerSender(
    db,
    ownerUserId,
    bot.id,
    webhookId,
    senderId,
  )
  if (!result.ok) {
    if (result.code === "not_found") {
      return { ok: false, status: 404, error: "trigger not found" }
    }
    if (result.code === "not_im") {
      return { ok: false, status: 400, error: "Allow-sender is only supported on IM and email triggers" }
    }
    if (result.code === "invalid_sender") {
      return { ok: false, status: 400, error: "Invalid sender address" }
    }
    return { ok: false, status: 400, error: "maximum allowed senders reached" }
  }

  if (ownerAuth) {
    await pushDaemonImDelta(env, bot.machineId, bot.id, result.webhook, {
      action: "allow_sender",
      senderId: result.normalizedSenderId,
      ownerAuth,
    })
  } else {
    await syncBotTriggerToMachine(env, bot.id, bot.machineId, result.webhook, ownerAuth)
  }

  const [machineContext, lastDelivery] = await Promise.all([
    getBotMachineContext(db, ownerUserId, bot.machineId),
    queries.communityBotWebhook.getLatestDeliveryForWebhook(db, webhookId),
  ])
  return {
    ok: true,
    webhook: toBotWebhookSummary(result.webhook, lastDelivery, machineContext, options),
    added: result.added,
  }
}
