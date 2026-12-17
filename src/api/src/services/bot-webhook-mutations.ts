import { BOT_IM_PAIRING_CODE_TTL_MS, BOT_WEBHOOK_MAX_PER_BOT, BOT_WEBHOOK_PROVIDER_META, DEFAULT_BOT_IM_CONFIG, defaultBotImAccessPolicy, isFeishuFamilyProvider, resolveFeishuRegion, type BotImConfig, type BotWebhookCreateInput, type BotWebhookSummary, type BotWebhookUpdateInput, type StoredBotWebhook } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiCommunityActor } from "../types"
import {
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

export type ApiWebhookMutationEnv = ApiWsDoEnv & ApiWebhookSecretEnv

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
  if (actor.kind === "work_thread_machine") {
    return { ok: false, status: 403, error: "forbidden: not available to work threads" }
  }
  if (actor.kind === "bot") {
    if (rawBotId !== "me") {
      return { ok: false, status: 403, error: "Bots can only access their own triggers" }
    }
    const bot = await queries.communityBot.getBotOwnedBy(db, actor.userId, actor.ownerUserId)
    if (!bot) return { ok: false, status: 404, error: "bot not found" }
    return {
      ok: true,
      ownerUserId: actor.ownerUserId,
      botId: actor.userId,
      bot: { id: bot.id, machineId: bot.machineId ?? null },
    }
  }
  const bot = await queries.communityBot.getBotOwnedBy(db, rawBotId, actor.userId)
  if (!bot) return { ok: false, status: 404, error: "bot not found" }
  return {
    ok: true,
    ownerUserId: actor.userId,
    botId: rawBotId,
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

export async function executeCreateBotWebhook(
  env: ApiWebhookMutationEnv,
  db: Database,
  req: Pick<Request, "url">,
  ownerUserId: string,
  bot: ApiOwnedTriggerBot,
  body: BotWebhookCreateInput,
): Promise<
  | {
      ok: true
      webhook: BotWebhookSummary
      webhookUrl?: string
      signingSecret: string | null
    }
  | { ok: false; status: 400 | 503; error: string }
> {
  const meta = BOT_WEBHOOK_PROVIDER_META[body.provider]
  const secretErr = checkWebhookSecretFlags(meta, body)
  if (secretErr) return { ok: false, status: 400, error: secretErr }

  const rawToken = newBotWebhookToken()
  const tokenHash = await hashBotWebhookToken(rawToken)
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
  if (
    meta.category === "im"
    && meta.transport === "cloud_webhook"
    && config.accessPolicy === "allowlist"
    && config.allowedSenders.length === 0
  ) {
    config.pairingCode = newImPairingCode()
    config.pairingExpiresAtMs = Date.now() + BOT_IM_PAIRING_CODE_TTL_MS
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
    const appId = body.feishuAppId?.trim()
    const appSecret = body.feishuAppSecret?.trim()
    if (!appId || !appSecret) {
      return {
        ok: false,
        status: 400,
        error: `${meta.label} App ID and App Secret are required`,
      }
    }
    const verificationToken = body.feishuVerificationToken?.trim() || null
    const encryptKey = body.feishuEncryptKey?.trim() || null
    if (!verificationToken && !encryptKey) {
      return {
        ok: false,
        status: 400,
        error: `${meta.label} Encrypt Key or Verification Token is required`,
      }
    }
    if (encryptKey && !verificationToken) {
      return {
        ok: false,
        status: 400,
        error: `${meta.label} Verification Token is required when Encrypt Key is configured`,
      }
    }
    config.region = resolveFeishuRegion(body.provider, body.feishuRegion)
    config.feishuAppId = appId
    outboundCreds = {
      platform: "feishu",
      appId,
      appSecret,
      verificationToken,
      encryptKey,
    }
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
  } else if (meta.secretMode === "generated") {
    returnedSigningSecret = newBotWebhookSigningSecret()
    secretToEncrypt = returnedSigningSecret
  } else if (meta.secretMode === "external") {
    if (body.signingSecret !== undefined) secretToEncrypt = body.signingSecret
  } else if (meta.secretMode === "optional") {
    if (body.signingSecret !== undefined) {
      secretToEncrypt = body.signingSecret
    } else if (body.requireSecret === true) {
      returnedSigningSecret = newBotWebhookSigningSecret()
      secretToEncrypt = returnedSigningSecret
    }
  }

  let signingSecretEnc: string | null = null
  if (secretToEncrypt) {
    try {
      signingSecretEnc = await encryptBotWebhookSecret(env, secretToEncrypt)
    } catch {
      return { ok: false, status: 503, error: "webhook signing secret service unavailable" }
    }
  }

  let outboundCredsEnc: string | null = null
  if (outboundCreds) {
    try {
      outboundCredsEnc = await encryptOutboundImCreds(env, outboundCreds)
    } catch {
      return { ok: false, status: 503, error: "credential encryption service unavailable" }
    }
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
    config: meta.category === "im" ? config : null,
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

  if (
    created.webhook.transport === "daemon_poll"
    && created.webhook.provider === "wechat"
    && bot.machineId
  ) {
    await pushImConfigSyncToMachine(env, bot.machineId, {
      type: "im:config_sync",
      botId: bot.id,
      triggerId: created.webhook.id,
      provider: "wechat",
      action: "upsert",
      enabled: created.webhook.enabled,
      name: created.webhook.name,
      accessPolicy: created.webhook.config.accessPolicy,
      allowedSenders: created.webhook.config.allowedSenders,
      instruction: created.webhook.instruction,
    })
  }

  const machineContext = await getBotMachineContext(db, ownerUserId, bot.machineId)
  return {
    ok: true,
    webhook: toBotWebhookSummary(created.webhook, null, machineContext),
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
): Promise<
  | {
      ok: true
      webhook: BotWebhookSummary
      webhookUrl?: string
      signingSecret?: string | null
    }
  | { ok: false; status: 400 | 404 | 503; error: string }
> {
  const existing = await queries.communityBotWebhook.getBotWebhookById(
    db,
    ownerUserId,
    bot.id,
    webhookId,
  )
  if (!existing) return { ok: false, status: 404, error: "webhook not found" }

  const meta = BOT_WEBHOOK_PROVIDER_META[existing.provider]
  const secretErr = checkWebhookSecretFlags(meta, body)
  if (secretErr) return { ok: false, status: 400, error: secretErr }

  let newToken: string | undefined
  let newTokenHash: string | undefined
  let returnedSigningSecret: string | null | undefined
  let nextSigningSecretEnc: string | null | undefined
  let hasSigningSecretEnc = false
  let nextOutboundCredsEnc: string | null | undefined
  let hasOutboundCredsEnc = false

  const nextConfig: BotImConfig = { ...existing.config }
  let hasConfig = false
  if (meta.category === "im") {
    if (body.accessPolicy !== undefined) {
      nextConfig.accessPolicy = body.accessPolicy
      hasConfig = true
    }
    if (body.allowedSenders !== undefined) {
      nextConfig.allowedSenders = body.allowedSenders
      hasConfig = true
    }
    if (body.requireMentionInGroups !== undefined && meta.supportsGroups) {
      nextConfig.requireMentionInGroups = body.requireMentionInGroups
      hasConfig = true
    }
  }
  if (meta.category === "im" && meta.transport === "cloud_webhook") {
    if (body.regeneratePairingCode === true) {
      nextConfig.pairingCode = newImPairingCode()
      nextConfig.pairingExpiresAtMs = Date.now() + BOT_IM_PAIRING_CODE_TTL_MS
      hasConfig = true
    } else if (nextConfig.accessPolicy === "anyone" || nextConfig.allowedSenders.length > 0) {
      if (nextConfig.pairingCode || nextConfig.pairingExpiresAtMs) {
        nextConfig.pairingCode = null
        nextConfig.pairingExpiresAtMs = null
        hasConfig = true
      }
    } else if (
      hasConfig
      && nextConfig.accessPolicy === "allowlist"
      && nextConfig.allowedSenders.length === 0
      && !nextConfig.pairingCode
    ) {
      nextConfig.pairingCode = newImPairingCode()
      nextConfig.pairingExpiresAtMs = Date.now() + BOT_IM_PAIRING_CODE_TTL_MS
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
      newToken = newBotWebhookToken()
      newTokenHash = await hashBotWebhookToken(newToken)
      const secretToken = newTelegramSecretToken()
      const registered = await registerTelegramWebhook(
        botToken,
        buildBotWebhookUrl(req, newToken),
        secretToken,
      )
      if (!registered.ok) return { ok: false, status: 400, error: registered.error }
      try {
        nextSigningSecretEnc = await encryptBotWebhookSecret(env, secretToken)
        hasSigningSecretEnc = true
        nextOutboundCredsEnc = await encryptOutboundImCreds(env, {
          platform: "telegram",
          botToken,
        })
        hasOutboundCredsEnc = true
      } catch {
        return { ok: false, status: 503, error: "credential encryption service unavailable" }
      }
      nextConfig.botUsername = registered.botUsername
      hasConfig = true
    }
  } else if (isFeishuFamilyProvider(existing.provider)) {
    if (existing.provider === "lark") {
      if (nextConfig.region !== "global") {
        nextConfig.region = "global"
        hasConfig = true
      }
    } else if (body.feishuRegion !== undefined) {
      nextConfig.region = body.feishuRegion
      hasConfig = true
    }
    if (body.feishuAppId !== undefined) {
      nextConfig.feishuAppId = body.feishuAppId
      hasConfig = true
    }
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
      if (!appId || !appSecret) {
        return {
          ok: false,
          status: 400,
          error: `${meta.label} App ID and App Secret are required`,
        }
      }
      const nextCreds: ApiOutboundImCreds = {
        platform: "feishu",
        appId,
        appSecret,
        verificationToken:
          body.feishuVerificationToken !== undefined
            ? body.feishuVerificationToken.trim() || null
            : (prevFeishu?.verificationToken ?? null),
        encryptKey:
          body.feishuEncryptKey !== undefined
            ? body.feishuEncryptKey.trim() || null
            : (prevFeishu?.encryptKey ?? null),
      }
      if (!nextCreds.verificationToken && !nextCreds.encryptKey) {
        return {
          ok: false,
          status: 400,
          error: `${meta.label} Encrypt Key or Verification Token is required`,
        }
      }
      if (nextCreds.encryptKey && !nextCreds.verificationToken) {
        return {
          ok: false,
          status: 400,
          error: `${meta.label} Verification Token is required when Encrypt Key is configured`,
        }
      }
      try {
        nextOutboundCredsEnc = await encryptOutboundImCreds(env, nextCreds)
        hasOutboundCredsEnc = true
      } catch {
        return { ok: false, status: 503, error: "credential encryption service unavailable" }
      }
      const credsChanged =
        appId !== (prevFeishu?.appId ?? existing.config.feishuAppId ?? "")
        || appSecret !== (prevFeishu?.appSecret ?? "")
        || nextCreds.encryptKey !== (prevFeishu?.encryptKey ?? null)
        || nextCreds.verificationToken !== (prevFeishu?.verificationToken ?? null)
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
      newToken = newBotWebhookToken()
      newTokenHash = await hashBotWebhookToken(newToken)
      nextConfig.feishuVerifiedAtMs = null
      hasConfig = true
    }
  } else if (existing.provider === "slack") {
    if (body.signingSecret !== undefined) {
      try {
        nextSigningSecretEnc = await encryptBotWebhookSecret(env, body.signingSecret)
      } catch {
        return { ok: false, status: 503, error: "webhook signing secret service unavailable" }
      }
      hasSigningSecretEnc = true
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
      try {
        nextOutboundCredsEnc = await encryptOutboundImCreds(env, {
          platform: "slack",
          botToken: token,
        })
        hasOutboundCredsEnc = true
      } catch {
        return { ok: false, status: 503, error: "credential encryption service unavailable" }
      }
    }
    if (body.rotateCredentials === true) {
      newToken = newBotWebhookToken()
      newTokenHash = await hashBotWebhookToken(newToken)
    }
  } else if (existing.provider !== "wechat") {
    if (body.signingSecret !== undefined) {
      try {
        nextSigningSecretEnc = await encryptBotWebhookSecret(env, body.signingSecret)
      } catch {
        return { ok: false, status: 503, error: "webhook signing secret service unavailable" }
      }
      hasSigningSecretEnc = true
    }

    if (body.rotateCredentials === true) {
      newToken = newBotWebhookToken()
      newTokenHash = await hashBotWebhookToken(newToken)
      if (meta.secretMode === "generated") {
        returnedSigningSecret = newBotWebhookSigningSecret()
        try {
          nextSigningSecretEnc = await encryptBotWebhookSecret(env, returnedSigningSecret)
        } catch {
          return { ok: false, status: 503, error: "webhook signing secret service unavailable" }
        }
        hasSigningSecretEnc = true
      } else if (meta.secretMode === "optional" && body.signingSecret === undefined) {
        const shouldHaveSecret =
          body.requireSecret !== undefined
            ? body.requireSecret
            : existing.signingSecretEnc !== null
        if (shouldHaveSecret) {
          returnedSigningSecret = newBotWebhookSigningSecret()
          try {
            nextSigningSecretEnc = await encryptBotWebhookSecret(env, returnedSigningSecret)
          } catch {
            return { ok: false, status: 503, error: "webhook signing secret service unavailable" }
          }
          hasSigningSecretEnc = true
        } else {
          returnedSigningSecret = null
          nextSigningSecretEnc = null
          hasSigningSecretEnc = true
        }
      }
    } else if (
      meta.secretMode === "optional"
      && body.requireSecret !== undefined
      && body.signingSecret === undefined
    ) {
      if (body.requireSecret && existing.signingSecretEnc === null) {
        returnedSigningSecret = newBotWebhookSigningSecret()
        try {
          nextSigningSecretEnc = await encryptBotWebhookSecret(env, returnedSigningSecret)
        } catch {
          return { ok: false, status: 503, error: "webhook signing secret service unavailable" }
        }
        hasSigningSecretEnc = true
      } else if (!body.requireSecret && existing.signingSecretEnc !== null) {
        returnedSigningSecret = null
        nextSigningSecretEnc = null
        hasSigningSecretEnc = true
      }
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
      hasSigningSecretEnc,
      config: hasConfig ? nextConfig : undefined,
      hasConfig,
      runtimeConfig: nextRuntimeConfig,
      hasRuntimeConfig,
      outboundCredsEnc: nextOutboundCredsEnc,
      hasOutboundCredsEnc,
    },
  )
  if (!updated) return { ok: false, status: 404, error: "webhook not found" }

  if (
    updated.transport === "daemon_poll"
    && updated.provider === "wechat"
    && bot.machineId
  ) {
    await pushImConfigSyncToMachine(env, bot.machineId, {
      type: "im:config_sync",
      botId: bot.id,
      triggerId: updated.id,
      provider: "wechat",
      action: "upsert",
      enabled: updated.enabled,
      name: updated.name,
      accessPolicy: updated.config.accessPolicy,
      allowedSenders: updated.config.allowedSenders,
      instruction: updated.instruction,
    })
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
    webhook: toBotWebhookSummary(updated, lastDelivery, machineContext),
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
  } else if (
    existing.transport === "daemon_poll"
    && existing.provider === "wechat"
    && bot?.machineId
  ) {
    await pushImConfigSyncToMachine(env, bot.machineId, {
      type: "im:config_sync",
      botId,
      triggerId: existing.id,
      provider: "wechat",
      action: "delete",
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
      return { ok: false, status: 400, error: "Allow-sender is only supported on IM triggers" }
    }
    return { ok: false, status: 400, error: "maximum allowed senders reached" }
  }

  if (
    result.webhook.transport === "daemon_poll"
    && result.webhook.provider === "wechat"
    && bot.machineId
  ) {
    await pushImConfigSyncToMachine(env, bot.machineId, {
      type: "im:config_sync",
      botId: bot.id,
      triggerId: result.webhook.id,
      provider: "wechat",
      action: "upsert",
      enabled: result.webhook.enabled,
      name: result.webhook.name,
      accessPolicy: result.webhook.config.accessPolicy,
      allowedSenders: result.webhook.config.allowedSenders,
      instruction: result.webhook.instruction,
    })
  }

  const [machineContext, lastDelivery] = await Promise.all([
    getBotMachineContext(db, ownerUserId, bot.machineId),
    queries.communityBotWebhook.getLatestDeliveryForWebhook(db, webhookId),
  ])
  return {
    ok: true,
    webhook: toBotWebhookSummary(result.webhook, lastDelivery, machineContext),
    added: result.added,
  }
}
