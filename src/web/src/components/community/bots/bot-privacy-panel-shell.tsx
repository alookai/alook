"use client"

import type { ReactNode } from "react"
import { isPresenceOnline } from "@alook/shared"
import * as m from "#paraglide/messages"
import { Loader2 } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { useBots } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useRequestedBotSelection } from "@/hooks/community/use-requested-bot-selection"
import { useUiHandlers } from "@/stores/community"
import { useCommunityWsStore } from "@/stores/community/ws"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotPrivacyPanelShell, type PrivacyPanelShellConfig } from "./bot-pii-panel"
import { BotPiiSkeleton } from "./bot-pii-skeleton"

export function LocalMachineFetchingState({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      data-slot="local-fetching-state"
      className="flex flex-col gap-4"
    >
      <div className="flex items-start gap-3 rounded-xl bg-muted/40 px-4 py-3">
        <Loader2
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p data-slot="local-fetching-title" className="text-sm font-medium leading-snug text-foreground">
            {m.community_bots_privacy_fetching_title()}
          </p>
          <p data-slot="local-fetching-body" className="text-xs leading-relaxed text-muted-foreground">
            {m.community_bots_privacy_fetching_body()}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-4" aria-hidden="true">
        {Array.from({ length: rows }, (_, idx) => (
          <Skeleton key={idx} className="h-24 w-full rounded-xl" />
        ))}
      </div>
    </div>
  )
}

export function PrivacyStatusBanner({
  role = "status",
  message,
  action,
}: { role?: "status" | "alert"; message: string; action?: ReactNode }) {
  return (
    <div
      role={role}
      className={
        "flex flex-wrap items-center justify-between gap-3 rounded-xl "
        + "bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
      }
    >
      <span>{message}</span>
      {action}
    </div>
  )
}

function DefaultReconnectButton({ machineId }: { machineId: string }) {
  const uiHandlers = useUiHandlers()
  return (
    <PrivacyReconnectMachineButton
      machineId={machineId}
      onReconnectMachine={() => {
        uiHandlers.cancelPendingNavigation?.()
        uiHandlers.navigatePath?.(`/c/me/machines?reconnect=${encodeURIComponent(machineId)}`)
      }}
    />
  )
}

export function PrivacyReconnectMachineButton({
  machineId,
  onReconnectMachine,
}: { machineId: string; onReconnectMachine?: () => void }) {
  if (!onReconnectMachine) return <DefaultReconnectButton machineId={machineId} />
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="min-h-11 shrink-0 sm:min-h-8"
      onClick={onReconnectMachine}
    >
      {m.community_bots_privacy_reconnect_machine()}
    </Button>
  )
}

function OpenBotsButton() {
  const uiHandlers = useUiHandlers()
  const { router } = useCommunityModuleLocation()
  return (
    <Button
      onClick={() => {
        uiHandlers.cancelPendingNavigation?.()
        router.push("/c/me/bots")
      }}
    >
      {m.community_bots_privacy_open_my_bots()}
    </Button>
  )
}

export function BotPrivacyManagedPanel({
  requestedBotId,
  onSelectBot,
  onReconnectMachine,
  embedded = false,
  errorSource,
  shell,
  renderPipeline,
}: {
  requestedBotId?: string
  onSelectBot?: (nextId: string, prevId?: string) => void
  onReconnectMachine?: (machineId: string) => void
  embedded?: boolean
  errorSource: string
  shell: PrivacyPanelShellConfig
  renderPipeline: (props: {
    owner: string
    bot: { id: string; name: string; image?: string | null; machineId: string; isActive?: boolean }
    online: boolean
    onReconnectMachine?: () => void
  }) => ReactNode
}) {
  const owner = useCommunityWsStore((state) => `${state.profileViewerId}:${state.profileAccountEpoch}`)
  const bots = useBots()
  const machines = useMachines()
  const currentBot = bots.bots.find((bot) => bot.id === requestedBotId) ?? bots.bots[0]
  const { chosenId, selectBot } = useRequestedBotSelection(requestedBotId, (nextId) => {
    onSelectBot?.(nextId, currentBot?.id)
  })
  const selected = bots.bots.find((bot) => bot.id === chosenId) ?? bots.bots[0]

  if (bots.isPending || bots.profilesPending) {
    return embedded ? (
      <div
        role="status"
        aria-busy="true"
        aria-label={m.community_bots_privacy_loading_bots()}
        className="flex flex-col gap-6"
      >
        <Skeleton className="h-5 w-80 max-w-full rounded" />
        <Skeleton className="h-12 w-full rounded-md sm:max-w-xs" />
      </div>
    ) : (
      <BotPiiSkeleton includeHeader={false} label={m.community_bots_privacy_loading_bots()} />
    )
  }

  if (bots.isError && !bots.data) {
    const errorFrame = (
      <ConversationResolutionErrorFrame
        as="div"
        title={m.community_bots_privacy_bots_error()}
        source={errorSource}
        error={bots.error}
        retrying={bots.isFetching}
        onRetry={() => { void bots.refetch() }}
      />
    )
    return embedded ? errorFrame : (
      <div className="flex min-h-0 flex-1 flex-col p-6">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex min-h-0 flex-1 flex-col`}>
          {errorFrame}
        </div>
      </div>
    )
  }

  const machine = machines.machines.find((item) => item.id === selected?.machineId)

  return (
    <BotPrivacyPanelShell
      {...shell}
      bots={bots.bots}
      selectedId={selected?.id ?? ""}
      onSelect={selectBot}
      embedded={embedded}
      emptyAction={<OpenBotsButton />}
    >
      {selected && machines.isPending ? (
        <Skeleton className="h-20 w-full" />
      ) : selected && machine?.status === undefined ? (
        <div role="status" className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{m.community_bots_privacy_machine_status_unknown()}</p>
          <Button variant="outline" onClick={() => { void machines.refetch() }}>
            {m.common_action_retry()}
          </Button>
        </div>
      ) : selected ? (
        renderPipeline({
          owner,
          bot: selected,
          online: isPresenceOnline(machine?.status),
          onReconnectMachine: onReconnectMachine ? () => onReconnectMachine(selected.machineId) : undefined,
        })
      ) : null}
    </BotPrivacyPanelShell>
  )
}
