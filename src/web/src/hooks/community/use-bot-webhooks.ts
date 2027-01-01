"use client"

import * as m from "#paraglide/messages"
import { useCallback, useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BotImAllowSenderResponseSchema,
  BotImQrStartResponseSchema,
  BotImQrStatusResponseSchema,
  BotWebhookCreateResponseSchema,
  BotWebhookDeliveriesResponseSchema,
  BotWebhookListResponseSchema,
  BotWebhookTestResponseSchema,
  BotWebhookUpdateResponseSchema,
  EmailConnectResultSchema,
  type BotImAllowSenderResponse,
  type BotImQrStartResponse,
  type BotImQrStatusResponse,
  type BotWebhookCreateInput,
  type BotWebhookCreateResponse,
  type BotWebhookDelivery,
  type BotWebhookSummary,
  type BotWebhookTestResponse,
  type BotWebhookUpdateInput,
  type BotWebhookUpdateResponse,
  type EmailConnectRequest,
  type EmailConnectResult,
} from "@alook/shared"
import { getErrorMessage } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import {
  asImProvider,
  buildEmailConnectSignSpec,
  buildImPolicyControlSpec,
  buildImPolicyUpdateSpec,
  buildImQrSignSpec,
} from "./im-policy-sign"
import { resolveBotForOwnerSign, resolveBotWebhookForOwnerSign } from "./resolve-bot-sign-meta"
import { useCommunityMutationOrigin } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"
import { webSdk } from "@/lib/alook-sdk"

function toLastDelivery(delivery: BotWebhookDelivery): BotWebhookSummary["lastDelivery"] {
  return {
    id: delivery.id,
    direction: delivery.direction,
    senderId: delivery.senderId,
    senderLabel: delivery.senderLabel,
    chatLabel: delivery.chatLabel,
    status: delivery.status,
    eventType: delivery.eventType,
    summary: delivery.summary,
    lastError: delivery.lastError,
    createdAt: delivery.createdAt,
  }
}

const withEmailMeta = <T extends { query?: Record<string, string | number | boolean | null | undefined> }>(
  opts?: T,
) => ({ ...opts, query: { ...opts?.query, emailMeta: "1" } })

export function useBotWebhooks(
  botId: string,
  open: boolean,
  options?: { pollWhile?: boolean },
) {
  const client = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(`bot-webhooks:${botId}`, open)
  const queryKey = communityKeys.botWebhooks(botId)
  const resolveMachineId = async () => (await resolveBotForOwnerSign(client, botId))?.machineId
  const resolveExistingImSign = async (webhookId: string, view: ReturnType<typeof source.capture>) => {
    const [existing, machineId] = await Promise.all([
      resolveBotWebhookForOwnerSign(
        client, botId, webhookId,
        () => origin.run(
          (opts) => webSdk.bots.listWebhooks(botId, withEmailMeta(opts)),
          { signal: view.signal, assertActive: view },
        ),
      ),
      resolveMachineId(),
    ])
    view()
    return { existing, machineId, provider: asImProvider(existing?.provider) }
  }

  const query = useQuery<{ webhooks: BotWebhookSummary[]; gmailOAuthEnabled?: boolean }>({
    queryKey,
    enabled: open && Boolean(botId),
    staleTime: 0,
    retry: false,
    refetchInterval: options?.pollWhile ? 2_500 : false,
    queryFn: async ({ signal }) => {
      const view = source.capture()
      view()
      const raw = await origin.run(
        (options) => webSdk.bots.listWebhooks(botId, withEmailMeta(options)),
        { signal: AbortSignal.any([signal, view.signal]), assertActive: view },
      )
      view()
      return BotWebhookListResponseSchema.parse(raw)
    },
  })

  const createMutation = useMutation<BotWebhookCreateResponse, Error, BotWebhookCreateInput>({
    mutationKey: [...queryKey, "create"],
    retry: false,
    mutationFn: async (input) => {
      const view = source.capture()
      view()
      const provider = asImProvider(input.provider)
      const machineId = provider ? await resolveMachineId() : undefined
      view()
      const spec = provider
        ? buildImPolicyControlSpec({
          botId, machineId, provider,
          action: "upsert", fields: input as Record<string, unknown>,
        })
        : null
      const raw = await origin.run(
        (options) => webSdk.bots.createWebhook(botId, input, withEmailMeta(withOwnerSign(options, spec))),
        { signal: view.signal, assertActive: view },
      )
      view()
      return BotWebhookCreateResponseSchema.parse(raw)
    },
    onSuccess: (created) => {
      client.setQueryData<{ webhooks: BotWebhookSummary[]; gmailOAuthEnabled?: boolean }>(queryKey, (current) => ({
        ...current,
        webhooks: [
          created.webhook,
          ...(current?.webhooks.filter((item) => item.id !== created.webhook.id) ?? []),
        ],
      }))
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
    },
  })

  const updateMutation = useMutation<
    BotWebhookUpdateResponse,
    Error,
    { webhookId: string; input: BotWebhookUpdateInput }
  >({
    mutationKey: [...queryKey, "update"],
    retry: false,
    mutationFn: async ({ webhookId, input }) => {
      const view = source.capture()
      view()
      const { existing, machineId, provider } = await resolveExistingImSign(webhookId, view)
      const spec = provider
        ? buildImPolicyUpdateSpec({
          botId, triggerId: webhookId, machineId,
          provider, existing, patch: input as Record<string, unknown>,
        })
        : null
      const raw = await origin.run(
        (options) => webSdk.bots.updateWebhook(botId, webhookId, input, withEmailMeta(withOwnerSign(options, spec))),
        { signal: view.signal, assertActive: view },
      )
      view()
      return BotWebhookUpdateResponseSchema.parse(raw)
    },
    onSuccess: (updated) => {
      client.setQueryData<{ webhooks: BotWebhookSummary[]; gmailOAuthEnabled?: boolean }>(queryKey, (current) => {
        if (!current) return { webhooks: [updated.webhook] }
        return {
          ...current,
          webhooks: current.webhooks.map((item) =>
            item.id === updated.webhook.id ? updated.webhook : item,
          ),
        }
      })
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
    },
  })

  const deleteMutation = useMutation<void, Error, string>({
    mutationKey: [...queryKey, "delete"],
    retry: false,
    mutationFn: async (webhookId) => {
      const view = source.capture()
      view()
      const { machineId, provider } = await resolveExistingImSign(webhookId, view)
      const spec = provider
        ? buildImPolicyControlSpec({
          botId, triggerId: webhookId, machineId, provider, action: "delete",
        })
        : null
      await origin.run(
        (options) => webSdk.bots.deleteWebhook(botId, webhookId, withOwnerSign(options, spec)),
        { signal: view.signal, assertActive: view },
      )
      view()
    },
    onSuccess: (_, webhookId) => {
      client.setQueryData<{ webhooks: BotWebhookSummary[]; gmailOAuthEnabled?: boolean }>(queryKey, (current) =>
        current
          ? { ...current, webhooks: current.webhooks.filter((item) => item.id !== webhookId) }
          : current,
      )
      client.removeQueries({
        queryKey: communityKeys.botWebhookDeliveries(botId, webhookId),
        exact: true,
      })
      client.removeQueries({
        queryKey: communityKeys.botImQrStatus(botId, webhookId),
        exact: true,
      })
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
    },
  })

  const testMutation = useMutation<BotWebhookTestResponse, Error, string>({
    mutationKey: [...queryKey, "test"],
    retry: false,
    mutationFn: async (webhookId) => {
      const view = source.capture()
      view()
      const raw = await origin.run(
        (options) => webSdk.bots.testWebhook(botId, webhookId, options),
        { signal: view.signal, assertActive: view },
      )
      view()
      return BotWebhookTestResponseSchema.parse(raw)
    },
    onSuccess: ({ delivery }, webhookId) => {
      client.setQueryData<{ webhooks: BotWebhookSummary[]; gmailOAuthEnabled?: boolean }>(queryKey, (current) =>
        current
          ? {
              ...current,
              webhooks: current.webhooks.map((item) =>
                item.id === webhookId
                  ? {
                      ...item,
                      lastTriggeredAt: delivery.createdAt,
                      lastDelivery: toLastDelivery(delivery),
                    }
                  : item,
              ),
            }
          : current,
      )
      const deliveriesKey = communityKeys.botWebhookDeliveries(botId, webhookId)
      client.setQueryData<{ deliveries: BotWebhookDelivery[] }>(deliveriesKey, (current) =>
        current
          ? {
              deliveries: [
                delivery,
                ...current.deliveries.filter((item) => item.id !== delivery.id),
              ],
            }
          : undefined,
      )
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
      void client.invalidateQueries({ queryKey: deliveriesKey, exact: true }).catch(() => undefined)
    },
  })

  const allowSenderMutation = useMutation<
    BotImAllowSenderResponse,
    Error,
    { webhookId: string; senderId: string }
  >({
    mutationKey: [...queryKey, "allow-sender"],
    retry: false,
    mutationFn: async ({ webhookId, senderId }) => {
      const view = source.capture()
      view()
      const { machineId, provider } = await resolveExistingImSign(webhookId, view)
      const spec = provider
        ? buildImPolicyControlSpec({
          botId, triggerId: webhookId, machineId,
          provider, action: "allow_sender", senderId,
        })
        : null
      const raw = await origin.run(
        (options) =>
          webSdk.bots.allowWebhookSender(botId, webhookId, senderId, withEmailMeta(withOwnerSign(options, spec))),
        { signal: view.signal, assertActive: view },
      )
      view()
      return BotImAllowSenderResponseSchema.parse(raw)
    },
    onSuccess: ({ webhook }) => {
      client.setQueryData<{ webhooks: BotWebhookSummary[]; gmailOAuthEnabled?: boolean }>(queryKey, (current) => {
        if (!current) return { webhooks: [webhook] }
        return {
          ...current,
          webhooks: current.webhooks.map((item) => (item.id === webhook.id ? webhook : item)),
        }
      })
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
    },
  })

  const startImQrMutation = useMutation<BotImQrStartResponse, Error, string>({
    mutationKey: [...queryKey, "im-qr-start"],
    retry: false,
    mutationFn: async (triggerId) => {
      const view = source.capture()
      view()
      const machineId = await resolveMachineId()
      view()
      const spec = buildImQrSignSpec(botId, triggerId, machineId)
      const raw = await origin.run(
        (options) => webSdk.bots.startImQr(botId, triggerId, withOwnerSign(options, spec)),
        { signal: view.signal, assertActive: view },
      )
      view()
      return BotImQrStartResponseSchema.parse(raw)
    },
    onMutate: (triggerId) => {
      void client.cancelQueries({
        queryKey: communityKeys.botImQrStatus(botId, triggerId),
        exact: true,
      })
    },
    onSuccess: async (started, triggerId) => {
      const qrKey = communityKeys.botImQrStatus(botId, triggerId)
      await client.cancelQueries({ queryKey: qrKey, exact: true })
      client.setQueryData<BotImQrStatusResponse>(qrKey, (current) => ({
        triggerId,
        connectionStatus: current?.connectionStatus ?? "scan_required",
        qrStatus: started.status,
        sessionId: started.sessionId,
        qrUrl: started.qrUrl,
        expiresAt: started.expiresAt,
        botAccountLabel: current?.botAccountLabel ?? null,
        error: null,
      }))
    },
  })

  const connectEmailMutation = useMutation<
    EmailConnectResult,
    Error,
    { triggerId: string; input: EmailConnectRequest }
  >({
    mutationKey: [...queryKey, "email-connect"],
    retry: false,
    mutationFn: async ({ triggerId, input }) => {
      const isOAuth = input.authType === "oauth"
      const view = isOAuth ? null : source.capture()
      view?.()
      const machineId = await resolveMachineId()
      view?.()
      const spec = buildEmailConnectSignSpec(botId, triggerId, machineId, input.accountEmail)
      const raw = await origin.run(
        (options) => webSdk.bots.connectEmailTrigger(botId, triggerId, input, withOwnerSign(options, spec)),
        view ? { signal: view.signal, assertActive: view } : undefined,
      )
      view?.()
      return EmailConnectResultSchema.parse(raw)
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
    },
  })

  return {
    ...query,
    webhooks: query.data?.webhooks ?? [],
    gmailOAuthEnabled: query.data?.gmailOAuthEnabled ?? false,
    createWebhook: createMutation.mutateAsync,
    updateWebhook: (webhookId: string, input: BotWebhookUpdateInput) =>
      updateMutation.mutateAsync({ webhookId, input }),
    deleteWebhook: deleteMutation.mutateAsync,
    testWebhook: testMutation.mutateAsync,
    allowSender: (webhookId: string, senderId: string) =>
      allowSenderMutation.mutateAsync({ webhookId, senderId }),
    startImQr: startImQrMutation.mutateAsync,
    connectEmail: (triggerId: string, input: EmailConnectRequest) =>
      connectEmailMutation.mutateAsync({ triggerId, input }),
    creating: createMutation.isPending,
    updating: updateMutation.isPending,
    deleting: deleteMutation.isPending,
    testing: testMutation.isPending,
    connectingEmail: connectEmailMutation.isPending,
    testingWebhookId: testMutation.isPending ? (testMutation.variables ?? null) : null,
    togglingWebhookId:
      updateMutation.isPending && updateMutation.variables?.input.enabled !== undefined
        ? updateMutation.variables.webhookId
        : null,
    allowingSenderKey: allowSenderMutation.isPending && allowSenderMutation.variables
      ? `${allowSenderMutation.variables.webhookId}:${allowSenderMutation.variables.senderId}`
      : null,
    startingQrTriggerId: startImQrMutation.isPending ? (startImQrMutation.variables ?? null) : null,
    pending:
      createMutation.isPending ||
      updateMutation.isPending ||
      deleteMutation.isPending ||
      testMutation.isPending ||
      allowSenderMutation.isPending ||
      startImQrMutation.isPending ||
      connectEmailMutation.isPending,
    capture: source.capture,
  }
}

export type PendingGmailOAuthHandoff = {
  handoffToken: string; botId: string; webhookId: string; accountEmail: string
}
type GmailOAuthHashResult = ({ kind: "handoff" } & PendingGmailOAuthHandoff) | { kind: "error"; code: string }
const GMAIL_OAUTH_PREFIX = "#gmail_oauth="
const GMAIL_OAUTH_ERR_PREFIX = "#gmail_oauth_error="

function readGmailOAuthHash(): GmailOAuthHashResult | null {
  if (typeof window === "undefined") return null
  const h = window.location.hash
  if (h.startsWith(GMAIL_OAUTH_ERR_PREFIX)) {
    try { return { kind: "error", code: decodeURIComponent(h.slice(GMAIL_OAUTH_ERR_PREFIX.length)) || "failed" } }
    catch { return { kind: "error", code: "failed" } }
  }
  if (!h.startsWith(GMAIL_OAUTH_PREFIX)) return null
  try {
    const p = JSON.parse(decodeURIComponent(h.slice(GMAIL_OAUTH_PREFIX.length))) as Partial<PendingGmailOAuthHandoff>
    if (p?.handoffToken && p.botId && p.webhookId && p.accountEmail) {
      return {
        kind: "handoff", handoffToken: p.handoffToken, botId: p.botId,
        webhookId: p.webhookId, accountEmail: p.accountEmail,
      }
    }
  } catch { /* invalid payload */ }
  return { kind: "error", code: "invalid_handoff" }
}

function clearGmailOAuthHash(): void {
  if (typeof window === "undefined") return
  const h = window.location.hash
  if (h.startsWith(GMAIL_OAUTH_PREFIX) || h.startsWith(GMAIL_OAUTH_ERR_PREFIX)) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  }
}

const reportOAuthHashErr = (code: string, onError: (msg: string) => void) => {
  if (code !== "cancelled") onError(m.community_bots_webhook_err_saved_verify_gmail())
}

export function useGmailOAuthHandoff<T extends { id: string }>(opts: {
  bots: readonly T[]; botsResolved?: boolean
  openWebhooks: (bot: T) => void; onError: (message: string) => void
}): { pendingHandoff: PendingGmailOAuthHandoff | null; consumeHandoff: () => void } {
  const [hashState, setHashState] = useState<GmailOAuthHashResult | null>(readGmailOAuthHash)
  const handledRef = useRef<string | null>(null)
  const optsRef = useRef(opts)
  useEffect(() => { optsRef.current = opts }, [opts])

  const matchedBot = hashState?.kind === "handoff" ? opts.bots.find((b) => b.id === hashState.botId) ?? null : null
  const pendingHandoff = hashState?.kind === "handoff" && (!opts.botsResolved || matchedBot !== null)
    ? hashState : null

  useEffect(() => {
    if (!hashState) return
    clearGmailOAuthHash()
    const key = hashState.kind === "error" ? `err:${hashState.code}` : hashState.handoffToken
    if (handledRef.current === key) return
    if (hashState.kind === "error") {
      handledRef.current = key
      reportOAuthHashErr(hashState.code, optsRef.current.onError)
    } else if (matchedBot) {
      handledRef.current = key
      optsRef.current.openWebhooks(matchedBot)
    } else if (opts.botsResolved) {
      handledRef.current = key
      optsRef.current.onError(m.community_bots_webhook_err_saved_verify_gmail())
    }
  }, [hashState, matchedBot, opts.botsResolved])

  const consumeHandoff = useCallback(() => setHashState(null), [])
  return { pendingHandoff, consumeHandoff }
}

export function useGmailOAuthSheetSync(opts: {
  botId: string; open: boolean; pendingHandoff?: PendingGmailOAuthHandoff | null; onConsumeHandoff?: () => void
  onConnect: (triggerId: string, input: EmailConnectRequest) => Promise<EmailConnectResult>
  onConnected: (accountEmail: string) => void; onError: (message: string) => void; onBfcacheRestore: () => void
}): void {
  const mountedRef = useRef(true)
  const handledTokenRef = useRef<string | null>(null)
  const optsRef = useRef(opts)
  useEffect(() => { optsRef.current = opts }, [opts])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    if (!opts.open || typeof window === "undefined") return
    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) optsRef.current.onBfcacheRestore() }
    window.addEventListener("pageshow", onPageShow)
    return () => window.removeEventListener("pageshow", onPageShow)
  }, [opts.open])
  useEffect(() => {
    if (!opts.open) return
    let handoff = opts.pendingHandoff?.botId === opts.botId ? opts.pendingHandoff : null
    if (!handoff) {
      const parsed = readGmailOAuthHash()
      if (!parsed) return
      clearGmailOAuthHash()
      if (parsed.kind === "error") {
        reportOAuthHashErr(parsed.code, optsRef.current.onError)
        return
      }
      if (parsed.botId !== opts.botId) return
      handoff = parsed
    }
    if (handledTokenRef.current === handoff.handoffToken) return
    handledTokenRef.current = handoff.handoffToken
    optsRef.current.onConsumeHandoff?.()
    const fallbackErr = m.community_bots_webhook_err_saved_verify_gmail()
    void optsRef.current.onConnect(handoff.webhookId, {
      authType: "oauth", accountEmail: handoff.accountEmail, handoffToken: handoff.handoffToken,
    }).then(
      (res) => {
        if (!mountedRef.current) return
        if (res.ok) optsRef.current.onConnected(res.accountEmail)
        else optsRef.current.onError(res.error || fallbackErr)
      },
      (err) => {
        if (mountedRef.current && !isAbortError(err)) optsRef.current.onError(getErrorMessage(err, fallbackErr))
      },
    )
  }, [opts.botId, opts.open, opts.pendingHandoff])
}

export function useBotWebhookDeliveries(
  botId: string,
  webhookId: string | null,
  open: boolean,
) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(
    `bot-webhook-deliveries:${botId}:${webhookId ?? "none"}`,
    open && Boolean(webhookId),
  )
  const queryKey = communityKeys.botWebhookDeliveries(botId, webhookId ?? "__none__")

  const query = useQuery<{ deliveries: BotWebhookDelivery[] }>({
    queryKey,
    enabled: open && Boolean(botId) && Boolean(webhookId),
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const view = source.capture()
      view()
      const raw = await origin.run(
        (options) => webSdk.bots.listWebhookDeliveries(botId, webhookId!, options),
        { signal: AbortSignal.any([signal, view.signal]), assertActive: view },
      )
      view()
      return BotWebhookDeliveriesResponseSchema.parse(raw)
    },
  })

  return {
    ...query,
    deliveries: query.data?.deliveries ?? [],
  }
}

export function useBotImQrStatus(
  botId: string,
  triggerId: string | null,
  open: boolean,
) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(
    `bot-im-qr:${botId}:${triggerId ?? "none"}`,
    open && Boolean(triggerId),
  )
  const queryKey = communityKeys.botImQrStatus(botId, triggerId ?? "__none__")

  const query = useQuery<BotImQrStatusResponse>({
    queryKey,
    enabled: open && Boolean(botId) && Boolean(triggerId),
    staleTime: 0,
    retry: false,
    refetchInterval: (q) => {
      const status = q.state.data?.qrStatus
      return status === "pending" || status === "scanned" ? 2_500 : false
    },
    queryFn: async ({ signal }) => {
      const view = source.capture()
      view()
      const raw = await origin.run(
        (options) => webSdk.bots.getImQrStatus(botId, triggerId!, options),
        { signal: AbortSignal.any([signal, view.signal]), assertActive: view },
      )
      view()
      return BotImQrStatusResponseSchema.parse(raw)
    },
  })

  return {
    ...query,
    qrState: query.data ?? null,
  }
}
