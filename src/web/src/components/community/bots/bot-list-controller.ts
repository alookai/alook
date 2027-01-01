"use client"


import * as m from "#paraglide/messages"
import { isSelfHostedPlan } from "@alook/shared"
import { createStore, useSelector, useAtom, useCreateAtom } from "@tanstack/react-store";
import { useMutationState, useQueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"

import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { isApiErrorCode } from "@/lib/errors"
import { removeCommunityParam } from "@/lib/community/navigation/community-route"
import { commitCommunityApplicationHistory } from "@/lib/community/navigation/application-location"
import { machineName as resolveMachineName } from "@/lib/community/bots/machine-name"
import { needsAgentOnOnlineMachines } from "@/lib/community/bots/machines"
import {
  useTrackEmptyStateShown,
  type EmptyStateVariantMap,
} from "@/hooks/community/use-empty-state-telemetry"
import { useMachines } from "@/hooks/community/use-machines"
import { useBilling } from "@/hooks/community/use-billing"
import { botUsageOptions } from "@/lib/community/bots/bots"
import {
  useBots,
  useBotUsage,
  useDeleteBot,
  useResetBotSession,
  useResetMachineAgents,
  useSetBotActive,
  type BotSummary,
  type BotsResourceResponse,
} from "@/hooks/community/use-bots"
import { useCreateOrGetDm } from "@/hooks/community/mutations"
import { useGmailOAuthHandoff } from "@/hooks/community/use-bot-webhooks"
import { useUiHandlers } from "@/stores/community"
import { resolveOwnedBotOnlineState } from "@/lib/community/bots/bot-activity-status"
import { useCanonicalProfilesByUserId, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useCommunityWsSelector } from "@/stores/community/ws-store"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"

import type { BotRoleTemplateId } from "@/lib/community/bots/bot-role-templates"
import type { DesktopAgentInstallGuide } from "@/lib/community/desktop-onboarding-agents"
import type { BotListController, BotStatusFilter } from "./bot-list-types"
import type { UsageWindowDays } from "./bot-token-usage-model"

export function useBotListController(): BotListController {
  const client = useQueryClient()
  const protocol = useMemo(
    () =>
      createStore({
        scrolledFor: null as string | null,
        suppressedAudit: null as string | null,
        targetAudit: null as string | null,
        suppressedEdit: null as string | null,
        activeUrlEdit: null as string | null,
        activityOpen: false,
        activityGeneration: 0,
      }),
    [],
  )
  const patchProtocol = useCallback((patch: Partial<ReturnType<typeof protocol.get>>) => protocol.setState((state) => ({ ...state, ...patch })), [protocol])
  const source = useCommunityViewSource("bot-list")
  const uiHandlers = useUiHandlers()
  const { router, searchParams, routeCommitted } = useCommunityModuleLocation()
  const navigation = useContext(CommunityRouteContext)?.navigation
  const dmOpenSeqRef = useRef(0)
  const botsQuery = useBots()
  const { bots } = botsQuery
  const isLoading = botsQuery.isPending || botsQuery.profilesPending === true
  const botsResolved = botsQuery.data !== undefined && botsQuery.profilesPending !== true
  const botsObserved = botsQuery.data?.observed !== false
  const isSelfHosted = isSelfHostedPlan(botsQuery.data?.plan)
  const [billingOpen, setBillingOpen] = useAtom(useCreateAtom(false))
  const billing = useBilling(null, !isSelfHosted && billingOpen)
  const viewPlan = () => {
    const next = new URL(routeCommitted ? window.location.href : `/c/me/bots?${searchParams.toString()}`, window.location.origin)
    next.searchParams.delete("billing")
    next.searchParams.set("settings", "billing")
    const href = `${next.pathname}${next.search}${next.hash}`
    if (routeCommitted) commitCommunityApplicationHistory("push", href)
    else router.push(href)
  }
  const machinesQuery = useMachines()
  const { machines, isPending: machinesLoading, refetch: refetchMachines } = machinesQuery
  const machinesError = machinesQuery.isError && machinesQuery.data === undefined
  const machinesUnknown = machinesQuery.data?.observed === false || machinesError
  const retryMachines = useCallback(() => {
    void refetchMachines({ cancelRefetch: false })
  }, [refetchMachines])
  const profilesByUserId = useCanonicalProfilesByUserId(bots.map((bot) => bot.id))
  const ws = useOptionalCommunityDbRegistry()?.runtime.ws
  const botContextUsageById = useCommunityWsSelector(ws, (state) => state.botContextUsageById)
  const botRuntimeById = useCommunityWsSelector(ws, (state) => state.botRuntimeById)
  const botRuntimeHydrated = useCommunityWsSelector(ws, (state) => state.botRuntimeHydrated)
  const [createOpen, setCreateOpen] = useAtom(useCreateAtom(false))
  const [rolesOpen, setRolesOpen] = useAtom(useCreateAtom(false))
  const [installAgentOpen, setInstallAgentOpen] = useAtom(useCreateAtom(false))
  const [installAgentId, setInstallAgentId] = useAtom(
    useCreateAtom<DesktopAgentInstallGuide["id"] | null>(null),
  )
  const [initialCreateTemplateId, setInitialCreateTemplateId] = useAtom(
    useCreateAtom<BotRoleTemplateId | null>(null),
  )
  const [statusFilter, setStatusFilter] = useAtom(useCreateAtom<BotStatusFilter>("all"))
  const [editingBotId, setEditingBotId] = useAtom(useCreateAtom<string | null>(null))
  const editingBot = bots.find((bot) => bot.id === editingBotId) ?? null
  const setEditingBot = (bot: BotSummary | null) => setEditingBotId(bot?.id ?? null)
  const [editOpen, setEditOpenState] = useAtom(useCreateAtom(false))
  const [membershipBotId, setMembershipBotId] = useAtom(useCreateAtom<string | null>(null))
  const [membershipsOpen, setMembershipsOpen] = useAtom(useCreateAtom(false))
  const [membershipsGeneration, setMembershipsGeneration] = useAtom(useCreateAtom(0))
  const membershipBot = bots.find((bot) => bot.id === membershipBotId) ?? null
  const openMemberships = (bot: BotSummary) => {
    setMembershipBotId(bot.id)
    setMembershipsGeneration((generation) => generation + 1)
    setMembershipsOpen(true)
  }
  const [webhooksBotId, setWebhooksBotId] = useAtom(useCreateAtom<string | null>(null))
  const [webhooksOpen, setWebhooksOpen] = useAtom(useCreateAtom(false))
  const [webhooksGeneration, setWebhooksGeneration] = useAtom(useCreateAtom(0))
  const webhooksBot = bots.find((bot) => bot.id === webhooksBotId) ?? null
  const openWebhooks = (bot: BotSummary) => {
    setWebhooksBotId(bot.id)
    setWebhooksGeneration((generation) => generation + 1)
    setWebhooksOpen(true)
  }
  const { pendingHandoff: pendingGmailOAuth, consumeHandoff: consumeGmailOAuth } = useGmailOAuthHandoff({
    bots,
    botsResolved,
    openWebhooks,
    onError: (message) => toast.error(message),
  })
  const [activityBotId, setActivityBotId] = useAtom(useCreateAtom<string | null>(null))
  const activityBot = bots.find((bot) => bot.id === activityBotId) ?? null
  const setActivityBot = useCallback((bot: BotSummary | null) => setActivityBotId(bot?.id ?? null), [setActivityBotId])
  const activityOpen = useSelector(protocol, (state) => state.activityOpen)
  const activityGeneration = useSelector(protocol, (state) => state.activityGeneration)
  const setActivityOpen = useCallback((activityOpen: boolean) => patchProtocol({ activityOpen }), [patchProtocol])
  const setActivityGeneration = useCallback((activityGeneration: number) => patchProtocol({ activityGeneration }), [patchProtocol])
  const [bugReportBotId, setBugReportBotId] = useAtom(useCreateAtom<string | null>(null))
  const bugReportBot = bots.find((bot) => bot.id === bugReportBotId) ?? null
  const setBugReportBot = (bot: Pick<BotSummary, "id" | "name"> | null) => setBugReportBotId(bot?.id ?? null)
  const [bugReportOpen, setBugReportOpen] = useAtom(useCreateAtom(false))
  const [deleteBotId, setDeleteBotId] = useAtom(useCreateAtom<string | null>(null))
  const [resetBotId, setResetBotId] = useAtom(useCreateAtom<string | null>(null))
  const confirmDelete = bots.find((bot) => bot.id === deleteBotId) ?? null
  const confirmReset = bots.find((bot) => bot.id === resetBotId) ?? null
  const setConfirmDelete = (bot: BotSummary | null) => setDeleteBotId(bot?.id ?? null)
  const setConfirmReset = (bot: BotSummary | null) => setResetBotId(bot?.id ?? null)
  const [confirmResetMachine, setConfirmResetMachine] = useAtom(useCreateAtom<string | null>(null))
  const [collapsedMachines, setCollapsedMachines] = useAtom(useCreateAtom<Set<string>>(new Set<string>()))
  const [activeTab, setActiveTab] = useAtom(useCreateAtom<"manage" | "usage">("manage"))
  const [usageWindowDays, setUsageWindowDays] = useAtom(useCreateAtom<UsageWindowDays>(30))
  const botUsageQuery = useBotUsage(activeTab === "usage")
  const prefetchUsage = useCallback(() => {
    void client.query(botUsageOptions()).catch(() => undefined)
  }, [client])
  const [helpOpen, setHelpOpen] = useAtom(useCreateAtom(false))
  const pendingBotIds = useMutationState({ filters: { mutationKey: [...communityKeys.bots(), "active-command"], status: "pending" }, select: (mutation) => (mutation.state.variables as { input: { id: string } }).input.id })
  const pendingActiveBotIds = useMemo(() => new Set(pendingBotIds), [pendingBotIds])
  const del = useDeleteBot()
  const resetSession = useResetBotSession()
  const resetMachineAgents = useResetMachineAgents()
  const setActive = useSetBotActive()
  const createOrGetDm = useCreateOrGetDm()
  const { start: startBotChat, pending: startingBotChat } = useStartBotChat(source)
  const createLabel = m.community_bots_create_title()
  const planSummary = !isSelfHosted && botsQuery.data?.plan && botsQuery.data.limit !== undefined && botsQuery.data.ownedCount !== undefined && botsQuery.data.activeCount !== undefined && botsQuery.data.isFounder !== undefined
    ? {
        plan: botsQuery.data.plan,
        limit: botsQuery.data.limit,
        ownedCount: botsQuery.data.ownedCount,
        activeCount: botsQuery.data.activeCount,
        isFounder: botsQuery.data.isFounder,
      }
    : null
  const canShowLimit = planSummary !== null
  const isAtCapacity = Boolean(
    planSummary && planSummary.ownedCount >= planSummary.limit,
  )
  const isCreateDisabled = isAtCapacity

  const chatWithBot = async (bot: BotSummary) => {
    const assert = source.capture()
    assert()
    const requestId = ++dmOpenSeqRef.current
    uiHandlers.cancelPendingNavigation?.()
    const intentCurrent = navigation?.captureIntent() ?? (() => true)
    const assertUi = () => {
      assert()
      if (dmOpenSeqRef.current !== requestId || !intentCurrent()) {
        throw new DOMException("Retired bot chat navigation", "AbortError")
      }
    }
    const cachedDmId = findCachedActiveDmId(client, bot.id)
    if (cachedDmId) {
      router.push(`/c/me/${cachedDmId}`)
      return
    }
    try {
      const data = await createOrGetDm.mutateAsync({ userId: bot.id, assertActive: assert })
      assertUi()
      router.push(`/c/me/${data.conversation.id}`)
    } catch (e) {
      toastApiError(e, m.community_bots_list_open_chat_failed(), assertUi)
    }
  }

  const askBotToCreate = async () => {
    const bot = bots.find((item) =>
      resolveOwnedBotOnlineState(
        item,
        profilesByUserId.get(item.id)?.presence,
        botRuntimeById.get(item.id),
        botRuntimeHydrated,
      ).online,
    ) ?? bots[0]
    if (bot) await startBotChat({
      botId: bot.id,
      content: m.community_bots_list_ask_create_prompt(),
      onAccepted: () => setCreateOpen(false),
      errorMessage: m.community_bots_list_ask_create_failed(),
    })
  }

  const openCreate = () => {
    if (isCreateDisabled) {
      setBillingOpen(true)
      return
    }
    setInitialCreateTemplateId(null)
    setCreateOpen(true)
  }

  const openBrowseRoles = () => {
    if (isCreateDisabled) {
      setBillingOpen(true)
      return
    }
    trackAnalyticsEvent({
      kind: "interaction",
      name: "bot_roles.open",
      surface: "bot_list",
      target: "empty_state",
    })
    setRolesOpen(true)
  }

  const openInstallAgent = (agentId: DesktopAgentInstallGuide["id"]) => {
    setInstallAgentId(agentId)
    setInstallAgentOpen(true)
  }

  const refreshMachinesForInstall = useCallback(async () => {
    const res = await refetchMachines({ cancelRefetch: false })
    return res?.data?.machines ?? machines
  }, [machines, refetchMachines])

  const openCreateWithTemplate = (id: BotRoleTemplateId | null) => {
    setRolesOpen(false)
    trackAnalyticsEvent({
      kind: "interaction",
      name: "bot_roles.pick",
      surface: "bot_roles_dialog",
      target: id ?? "blank",
    })
    if (isCreateDisabled) {
      setBillingOpen(true)
      return
    }
    setInitialCreateTemplateId(id)
    setCreateOpen(true)
  }

  const setBotActive = async (bot: BotSummary, active: boolean) => {
    if (pendingActiveBotIds.has(bot.id) || bot.isActive === active || client.getMutationCache().findAll({ mutationKey: [...communityKeys.bots(), "active-command"], status: "pending" }).some((mutation) => (mutation.state.variables as { input: { id: string } }).input.id === bot.id)) return
    const assert = source.capture()
    assert()
    try {
      await setActive.mutateAsync({ id: bot.id, active, assertActive: assert })
      assert()
      toast.success(
        active
          ? m.community_bots_list_now_active({ name: bot.name })
          : m.community_bots_list_now_inactive({ name: bot.name }),
      )
    } catch (error) {
      try { assert() } catch { return }
      const status = (error as { status?: number } | undefined)?.status
      if (status === 409 && isApiErrorCode(error, "BOT_ACTIVE_LIMIT_REACHED")) {
        if (canShowLimit) {
          setBillingOpen(true)
        } else {
          toast.error(m.community_bots_list_active_limit_error())
        }
      } else {
        toastApiError(
          error,
          active
            ? m.community_bots_list_activate_failed({ name: bot.name })
            : m.community_bots_list_deactivate_failed({ name: bot.name }),
        )
      }
    }
  }

  const machineName = (id: string): string => {
    const machine = machines.find((item) => item.id === id)
    if (!machine) return m.community_bots_list_machine_unavailable()
    return resolveMachineName(machine)
  }

  const groups = useMemo(() => {
    const byMachine = new Map<string, BotSummary[]>()
    for (const bot of bots) {
      const list = byMachine.get(bot.machineId)
      if (list) list.push(bot)
      else byMachine.set(bot.machineId, [bot])
    }
    const orderedIds = [
      ...machines.map((machine) => machine.id).filter((id) => byMachine.has(id)),
      ...[...byMachine.keys()].filter((id) => !machines.some((machine) => machine.id === id)),
    ]
    return orderedIds.map((machineId) => ({
      machineId,
      machine: machines.find((machine) => machine.id === machineId) ?? null,
      bots: byMachine.get(machineId)!,
    }))
  }, [bots, machines])

  const targetMachineId = searchParams.get("machineId")
  const targetAuditBotId = searchParams.get("audit")
  const targetEditBotId = searchParams.get("edit")
  const effectiveAuditBotId = targetEditBotId ? null : targetAuditBotId
  const [highlightId, setHighlightId] = useAtom(useCreateAtom<string | null>(null))
  const groupRefs = useRef<Record<string, HTMLDivElement | null>>({})
  useLayoutEffect(() => {
    patchProtocol({ targetAudit: effectiveAuditBotId })
  }, [patchProtocol, protocol, effectiveAuditBotId])
  useEffect(() => {
    if (!routeCommitted || !targetMachineId || bots.length === 0) return
    const assert = source.tryCapture()
    if (!assert) return
    setActiveTab("manage")
    setCollapsedMachines((current) => {
      if (!current.has(targetMachineId)) return current
      const next = new Set(current)
      next.delete(targetMachineId)
      return next
    })
    if (protocol.get().scrolledFor === targetMachineId) return
    patchProtocol({ scrolledFor: targetMachineId })
    groupRefs.current[targetMachineId]?.scrollIntoView({ behavior: "smooth", block: "start" })
    setHighlightId(targetMachineId)
    const timer = setTimeout(() => {
      try {
        assert.assertOwner()
        setHighlightId(null)
      } catch {}
    }, 2000)
    return () => clearTimeout(timer)
  }, [routeCommitted, targetMachineId, bots.length, setActiveTab, setCollapsedMachines, protocol, source, patchProtocol, setHighlightId])

  useEffect(() => {
    if (!routeCommitted || !botsResolved) return

    if (!targetEditBotId) {
      if (protocol.get().suppressedEdit !== null) {
        patchProtocol({ suppressedEdit: null })
      }
      if (protocol.get().activeUrlEdit !== null) {
        patchProtocol({ activeUrlEdit: null })
        if (editOpen) setEditOpenState(false)
      }
    } else if (protocol.get().suppressedEdit !== targetEditBotId) {
      const targetEditBot = bots.find((bot) => bot.id === targetEditBotId)
      if (!targetEditBot) {
        if (botsObserved) {
          const wasUrlEdit = protocol.get().activeUrlEdit !== null
          patchProtocol({ suppressedEdit: targetEditBotId, activeUrlEdit: null })
          if (editOpen && (wasUrlEdit || editingBotId === targetEditBotId)) {
            setEditOpenState(false)
          }
          const query = searchParams.toString()
          router.replace(removeCommunityParam(`/c/me/bots${query ? `?${query}` : ""}`, "edit"))
        }
      } else {
        patchProtocol({ suppressedEdit: null, activeUrlEdit: targetEditBot.id })
        if (editingBotId !== targetEditBot.id) setEditingBotId(targetEditBot.id)
        if (!editOpen) setEditOpenState(true)
      }
    }

    if (!effectiveAuditBotId) {
      patchProtocol({ suppressedAudit: null })
      if (activityOpen) {
        setActivityOpen(false)
      }
      return
    }
    if (protocol.get().suppressedAudit === effectiveAuditBotId) return

    const targetBot = bots.find((bot) => bot.id === effectiveAuditBotId)
    if (!targetBot) {
      if (!botsObserved) return
      patchProtocol({ suppressedAudit: effectiveAuditBotId })
      if (activityOpen) {
        setActivityOpen(false)
      }
      const query = searchParams.toString()
      router.replace(removeCommunityParam(`/c/me/bots${query ? `?${query}` : ""}`, "audit"))
      return
    }

    patchProtocol({ suppressedAudit: null })
    const targetChanged = activityBot?.id !== targetBot.id
    if (!activityOpen || targetChanged) {
      const nextGeneration = protocol.get().activityGeneration + 1
      setActivityGeneration(nextGeneration)
    }
    if (targetChanged) setActivityBot(targetBot)
    if (!activityOpen) {
      setActivityOpen(true)
    }
  }, [
    routeCommitted,
    activityBot,
    activityOpen,
    bots,
    botsResolved,
    botsObserved,
    editOpen,
    editingBotId,
    effectiveAuditBotId,
    patchProtocol,
    protocol,
    router,
    searchParams,
    setActivityBot,
    setActivityGeneration,
    setActivityOpen,
    setEditOpenState,
    setEditingBotId,
    targetEditBotId,
  ])

  const setEditOpen = useCallback(
    (open: boolean) => {
      setEditOpenState(open)
      if (open) {
        patchProtocol({ activeUrlEdit: null })
        return
      }
      patchProtocol({
        activeUrlEdit: null,
        ...(targetEditBotId ? { suppressedEdit: targetEditBotId } : {}),
      })
      if (targetEditBotId) {
        const query = searchParams.toString()
        router.replace(removeCommunityParam(`/c/me/bots${query ? `?${query}` : ""}`, "edit"))
      }
    },
    [patchProtocol, router, searchParams, setEditOpenState, targetEditBotId],
  )

  const openActivity = (bot: BotSummary) => {
    uiHandlers.cancelPendingNavigation?.()
    patchProtocol({ suppressedAudit: null })
    const next = new URLSearchParams(searchParams.toString())
    next.set("audit", bot.id)
    router.push(`/c/me/bots?${next.toString()}`)
  }

  const onActivityOpenChange = (open: boolean) => {
    if (open) return
    if (targetAuditBotId) patchProtocol({ suppressedAudit: targetAuditBotId })
    setActivityOpen(false)
    const query = searchParams.toString()
    router.replace(removeCommunityParam(`/c/me/bots${query ? `?${query}` : ""}`, "audit"))
  }

  const onActivityOpenChangeComplete = (open: boolean, generation: number) => {
    try { source.capture()() } catch { return }
    if (open || generation !== protocol.get().activityGeneration || protocol.get().activityOpen) return
    const targetId = protocol.get().targetAudit
    const hasUnsuppressedValidTarget = Boolean(
      targetId &&
      protocol.get().suppressedAudit !== targetId &&
      client.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots.some((bot) => bot.id === targetId),
    )
    if (hasUnsuppressedValidTarget) return
    setActivityBot(null)
  }

  const openMachines = () => {
    uiHandlers.cancelPendingNavigation?.()
    router.push("/c/me/machines")
  }
  const bringMachineOnline = (machineId: string) => {
    uiHandlers.cancelPendingNavigation?.()
    router.push(`/c/me/machines?reconnect=${machineId}`)
  }

  const deleteConfirmedBot = async () => {
    if (!confirmDelete) return
    const assert = source.capture(), id = confirmDelete.id
    assert()
    const name = confirmDelete.name
    try {
      await del.mutateAsync({ id: confirmDelete.id, assertActive: assert })
      assert()
      toast.success(m.community_bots_webhook_toast_deleted({ name }))
    } catch (e) {
      toastApiError(e, m.community_bots_list_delete_failed(), assert)
    } finally {
      try { assert(); setDeleteBotId((current) => current === id ? null : current) } catch {}
    }
  }

  const resetConfirmedBot = async () => {
    if (!confirmReset) return
    const assert = source.capture(), id = confirmReset.id
    assert()
    try {
      await resetSession.mutateAsync({ id: confirmReset.id, assertActive: assert })
      assert()
      toast.success(m.community_bots_list_restart_requested())
    } catch (e) {
      try { assert() } catch { return }
      const status = (e as { status?: number } | undefined)?.status
      const message = (e as { message?: string } | undefined)?.message ?? ""
      if (status === 409 && message.toLowerCase().includes("offline")) {
        toast.error(m.community_bots_list_restart_offline())
      } else {
        toastApiError(e, m.community_bots_list_restart_failed())
      }
    } finally {
      try { assert(); setResetBotId((current) => current === id ? null : current) } catch {}
    }
  }

  const resetConfirmedMachine = async () => {
    if (!confirmResetMachine) return
    const assert = source.capture(), id = confirmResetMachine
    assert()
    const name = machineName(confirmResetMachine)
    try {
      const { dispatched } = await resetMachineAgents.mutateAsync({ id: confirmResetMachine, assertActive: assert })
      assert()
      toast.success(
        dispatched === 1
          ? m.community_bots_list_restarting_machine_one({ count: dispatched, machine: name })
          : m.community_bots_list_restarting_machine_other({ count: dispatched, machine: name }),
      )
    } catch (e) {
      try { assert() } catch { return }
      const status = (e as { status?: number } | undefined)?.status
      const message = (e as { message?: string } | undefined)?.message ?? ""
      if (status === 409 && message.toLowerCase().includes("offline")) {
        toast.error(m.community_bots_list_restart_machine_offline({ machine: name }))
      } else {
        toastApiError(e, m.community_bots_list_restart_machine_failed())
      }
    } finally {
      try { assert(); setConfirmResetMachine((current) => current === id ? null : current) } catch {}
    }
  }

  const usageGroups = useMemo(() => {
    const usageByBotId = botUsageQuery.data?.usageByBotId
    if (!usageByBotId) return groups
    return groups.map((group) => ({
      ...group,
      bots: group.bots.map((bot) => {
        const usage = usageByBotId[bot.id]
        return usage ? { ...bot, usage } : bot
      }),
    }))
  }, [botUsageQuery.data, groups])

  const initialError = botsQuery.data === undefined && botsQuery.isError
  const needsMachine = !machinesLoading && !machinesUnknown && !machinesError && machines.length === 0
  const needsAgent =
    !needsMachine
    && needsAgentOnOnlineMachines(machines, {
      loading: machinesLoading,
      unknown: machinesUnknown,
      error: machinesError,
    })
  const botsEmptyVariant: EmptyStateVariantMap["bots"] | null = (() => {
    if (bots.length === 0) {
      if (machinesError) return "machines_error"
      if (machinesLoading || machinesUnknown) return null
      if (needsMachine) return "no_machine"
      return needsAgent ? "needs_agent" : "ready"
    }
    if (statusFilter === "all") return null
    const onlineCount = bots.filter((bot) => {
      const runtime = botRuntimeById.get(bot.id)
      const presence = profilesByUserId.get(bot.id)?.presence ?? bot.presence
      if (bot.isActive === undefined && !runtime) return presence === "online"
      return resolveOwnedBotOnlineState(
        bot,
        presence,
        runtime,
        botRuntimeHydrated,
      ).online
    }).length
    if (statusFilter === "online" && onlineCount === 0) return "filter_online"
    if (statusFilter === "offline" && onlineCount === bots.length) return "filter_offline"
    return null
  })()
  useTrackEmptyStateShown(
    "bots",
    botsEmptyVariant,
    !(isLoading && bots.length === 0) && !initialError,
  )

  return {
    viewPlan,
    billingOpen,
    setBillingOpen,
    billingOffers: billing.data?.offers,
    canShowLimit,
    hidePlanSummary: isSelfHosted,
    bots,
    planSummary,
    isCreateDisabled,
    pendingActiveBotIds,
    setBotActive,
    isLoading,
    initialError,
    initialLoadError: botsQuery.error,
    retryInitialLoad: () => { void botsQuery.refetch() },
    retryingInitialLoad: botsQuery.isFetching,
    machines,
    machinesLoading,
    machinesUnknown,
    machinesError,
    needsAgent,
    retryingMachines: machinesQuery.isFetching,
    retryMachines,
    profilesByUserId,
    botContextUsageById,
    botRuntimeById,
    botRuntimeHydrated,
    createOpen,
    setCreateOpen,
    rolesOpen,
    setRolesOpen,
    installAgentOpen,
    setInstallAgentOpen,
    installAgentId,
    openInstallAgent,
    refreshMachinesForInstall,
    initialCreateTemplateId,
    openBrowseRoles,
    openCreateWithTemplate,
    editingBot,
    setEditingBot,
    editOpen,
    setEditOpen,
    membershipBot,
    membershipsOpen,
    setMembershipsOpen,
    membershipsGeneration,
    openMemberships,
    webhooksBot,
    webhooksOpen,
    setWebhooksOpen,
    webhooksGeneration,
    openWebhooks,
    pendingGmailOAuth,
    consumeGmailOAuth,
    activityBot,
    activityOpen,
    activityGeneration,
    openActivity,
    onActivityOpenChange,
    onActivityOpenChangeComplete,
    bugReportBot,
    setBugReportBot,
    bugReportOpen,
    setBugReportOpen,
    confirmDelete,
    setConfirmDelete,
    confirmReset,
    setConfirmReset,
    confirmResetMachine,
    setConfirmResetMachine,
    collapsedMachines,
    setCollapsedMachines,
    activeTab,
    setActiveTab,
    statusFilter,
    setStatusFilter,
    usageWindowDays,
    setUsageWindowDays,
    usageGroups,
    usageLoading: activeTab === "usage" && botUsageQuery.isPending && botUsageQuery.data === undefined,
    usageError: activeTab === "usage" && botUsageQuery.isError && botUsageQuery.data === undefined,
    retryUsageLoad: () => { void botUsageQuery.refetch() },
    prefetchUsage,
    helpOpen,
    setHelpOpen,
    createLabel,
    groups,
    highlightId,
    groupRefs,
    chatWithBot,
    askBotToCreate,
    startingBotChat,
    openCreate,
    openMachines,
    bringMachineOnline,
    machineName,
    deleteConfirmedBot,
    resetConfirmedBot,
    resetConfirmedMachine,
  }
}
