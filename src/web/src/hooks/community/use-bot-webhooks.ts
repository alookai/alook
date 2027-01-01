"use client"

import * as m from "#paraglide/messages"
import { useEffect, useRef } from "react"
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

type PendingGmailOAuth =
  | { kind: "handoff"; handoffToken: string; botId: string; webhookId: string; accountEmail: string }
  | { kind: "error"; code: string }

let pendingGmailOAuth: PendingGmailOAuth | null = null
const inFlightGmailOAuth = new Map<string, Promise<EmailConnectResult>>()

export function resetGmailOAuthHandoffForTests(): void {
  pendingGmailOAuth = null
  inFlightGmailOAuth.clear()
}

function captureGmailOAuthHash(): PendingGmailOAuth | null {
  if (typeof window === "undefined") return pendingGmailOAuth
  const hash = window.location.hash
  if (!hash) return pendingGmailOAuth
  const isErr = hash.startsWith("#gmail_oauth_error=")
  if (!isErr && !hash.startsWith("#gmail_oauth=")) return pendingGmailOAuth
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  if (isErr) {
    try {
      return (pendingGmailOAuth = { kind: "error", code: decodeURIComponent(hash.slice(19)) || "failed" })
    } catch {
      return (pendingGmailOAuth = { kind: "error", code: "failed" })
    }
  }
  try {
    const p = JSON.parse(decodeURIComponent(hash.slice(13))) as Partial<
      Extract<PendingGmailOAuth, { kind: "handoff" }>
    >
    if (p?.handoffToken && p.botId && p.webhookId && p.accountEmail) {
      return (pendingGmailOAuth = {
        kind: "handoff", handoffToken: p.handoffToken, botId: p.botId,
        webhookId: p.webhookId, accountEmail: p.accountEmail,
      })
    }
  } catch { /* invalid payload */ }
  return (pendingGmailOAuth = { kind: "error", code: "invalid_handoff" })
}

function consumePendingOAuthError(
  pending: PendingGmailOAuth,
  onError: (msg: string) => void,
): pending is Extract<PendingGmailOAuth, { kind: "error" }> {
  if (pending.kind !== "error") return false
  pendingGmailOAuth = null
  if (pending.code !== "cancelled") onError(m.community_bots_webhook_err_saved_verify_gmail())
  return true
}

export function useGmailOAuthBootHandoff<T extends { id: string }>(opts: {
  bots: readonly T[]; botsResolved?: boolean
  openWebhooks: (bot: T) => void; onError: (message: string) => void
}): void {
  const openedRef = useRef<string | null>(null)
  const optsRef = useRef(opts)
  useEffect(() => { optsRef.current = opts }, [opts])
  useEffect(() => {
    const pending = captureGmailOAuthHash()
    if (!pending || consumePendingOAuthError(pending, optsRef.current.onError)) return
    if (openedRef.current === pending.handoffToken) return
    const bot = optsRef.current.bots.find((b) => b.id === pending.botId)
    if (!bot) {
      if (opts.botsResolved) {
        pendingGmailOAuth = null
        optsRef.current.onError(m.community_bots_webhook_err_saved_verify_gmail())
      }
      return
    }
    openedRef.current = pending.handoffToken
    optsRef.current.openWebhooks(bot)
  }, [opts.bots, opts.botsResolved])
}

export function useGmailOAuthReturnHandoff(opts: {
  botId: string; enabled: boolean
  onConnect: (triggerId: string, input: EmailConnectRequest) => Promise<EmailConnectResult>
  onConnected: (accountEmail: string) => void; onError: (message: string) => void
  onBfcacheRestore?: () => void
}): void {
  const optsRef = useRef(opts)
  useEffect(() => { optsRef.current = opts }, [opts])
  useEffect(() => {
    if (!opts.enabled || typeof window === "undefined") return
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) optsRef.current.onBfcacheRestore?.()
    }
    window.addEventListener("pageshow", onPageShow)
    return () => window.removeEventListener("pageshow", onPageShow)
  }, [opts.enabled])
  useEffect(() => {
    if (!opts.enabled) return
    const pending = captureGmailOAuthHash()
    if (!pending || consumePendingOAuthError(pending, optsRef.current.onError)) return
    if (pending.botId !== opts.botId) return
    const key = `${pending.botId}:${pending.webhookId}:${pending.handoffToken}`
    const promise = inFlightGmailOAuth.get(key) ?? optsRef.current.onConnect(pending.webhookId, {
      authType: "oauth", accountEmail: pending.accountEmail, handoffToken: pending.handoffToken,
    })
    inFlightGmailOAuth.set(key, promise)
    let active = true
    const fallbackErr = m.community_bots_webhook_err_saved_verify_gmail()
    const clear = () => {
      if (pendingGmailOAuth?.kind === "handoff" && pendingGmailOAuth.handoffToken === pending.handoffToken) {
        pendingGmailOAuth = null
      }
      inFlightGmailOAuth.delete(key)
    }
    void promise.then(
      (res) => {
        clear()
        if (!active) return
        if (res.ok) optsRef.current.onConnected(res.accountEmail)
        else optsRef.current.onError(res.error || fallbackErr)
      },
      (err) => {
        clear()
        if (!active || isAbortError(err)) return
        optsRef.current.onError(getErrorMessage(err, fallbackErr))
      },
    )
    return () => { active = false }
  }, [opts.botId, opts.enabled])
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
