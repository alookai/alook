"use client"

import { useEffect, useRef, useState } from "react"
import { RefreshCw } from "@/components/icons/lucide";
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCommunityWsStore } from "@/stores/community/ws"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { isPresenceOnline } from "@alook/shared"
import { useBots } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useBotPii } from "@/hooks/community/use-bot-pii"
import { useRequestedBotSelection } from "@/hooks/community/use-requested-bot-selection"
import { Button } from "@/components/ui/button"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { Skeleton } from "@/components/ui/skeleton"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotPiiPanel, BotPiiWorkspace } from "./bot-pii-panel"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { useUiHandlers } from "@/stores/community"
import { BotPiiList } from "./bot-pii-list"
import { BotPiiChatAction } from "./bot-pii-chat-action"
import { BotPiiPlayground } from "./bot-pii-playground"

function BotPipeline({
  botId,
  botName,
  machineId,
  online,
  highlightedFilterId,
  onDismissFilterHighlight,
}: {
  botId: string
  botName: string
  machineId: string
  online: boolean
  highlightedFilterId?: string
  onDismissFilterHighlight?: () => void
}) {
  const pii = useBotPii(botId, machineId, online)
  const [input, setInput] = useAtom(useCreateAtom(""))
  const active = useConversationActivity()
  const { clearPreview } = pii
  const listRevealRef = useRef<HTMLDivElement>(null)
  const loadingFilters = !pii.snapshot && !pii.unavailable && !pii.error
  useSkeletonRevealMotion({ ref: listRevealRef, loading: loadingFilters })
  useEffect(() => { if (!active) { setInput(""); clearPreview() } }, [active, setInput, clearPreview])
  return (
    <BotPiiWorkspace
      action={<BotPiiChatAction botId={botId} />}
      reload={<Button variant="outline" className="gap-2" aria-busy={pii.pending && !pii.previewPending} disabled={pii.pending || !online} onClick={() => { void pii.reload() }}><RefreshCw aria-hidden="true" className={pii.pending && !pii.previewPending ? "animate-spin motion-reduce:animate-none" : undefined} />Reload filters</Button>}
      playground={<BotPiiPlayground value={input} onValueChange={value => { setInput(value); pii.clearPreview() }}
        result={pii.output} triggeredFilters={pii.triggeredFilters} pending={pii.previewPending} error={pii.previewError ?? pii.unavailable}
        disabled={pii.pending || !pii.snapshot || Boolean(pii.unavailable)} onRun={() => { void pii.preview(input) }} />}
    >
      {pii.snapshot ? <div ref={listRevealRef}><BotPiiList botName={botName} plugins={pii.snapshot.plugins} pending={pii.pending} error={pii.error} unavailable={pii.unavailable}
        highlightedFilterId={highlightedFilterId} onDismissHighlight={onDismissFilterHighlight}
        onSetEnabled={(id, enabled) => { void pii.setEnabled(id, enabled) }} onDelete={pii.remove} /></div>
        : pii.unavailable || pii.error ? <p role={pii.error ? "alert" : "status"} className="text-sm text-muted-foreground">{pii.unavailable ?? pii.error}</p>
        : <div role="status" aria-label="Loading filters" className="flex flex-col gap-4">{[0, 1, 2].map(id => <Skeleton key={id} className="h-24 w-full rounded-md" />)}</div>}
    </BotPiiWorkspace>
  )
}

// Mounted only in the no-bots empty state, so the route hooks stay out of the bot pipeline.
function OpenBotsButton() {
  const uiHandlers = useUiHandlers()
  const { router } = useCommunityModuleLocation()
  return <Button onClick={() => { uiHandlers.cancelPendingNavigation?.(); router.push("/c/me/bots") }}>Open My Bots</Button>
}

export function BotPiiView({
  requestedBotId,
  requestedFilterId,
  onSelectBot,
  onDismissFilterHighlight,
}: {
  requestedBotId?: string
  requestedFilterId?: string
  onSelectBot?: (id: string) => void
  onDismissFilterHighlight?: (botId?: string) => void
} = {}) {
  const owner = useCommunityWsStore(state => `${state.profileViewerId}:${state.profileAccountEpoch}`)
  const bots = useBots()
  const machines = useMachines()
  const { chosenId, selectBot } = useRequestedBotSelection(requestedBotId, onSelectBot)
  const [dismissedFilterKey, setDismissedFilterKey] = useState<string | null>(null)
  if (!requestedFilterId && dismissedFilterKey !== null) {
    setDismissedFilterKey(null)
  }
  const selected = bots.bots.find(bot => bot.id === chosenId) ?? bots.bots[0]
  if (bots.isPending || bots.profilesPending) return <div role="status" aria-label="Loading bots" className="p-4 sm:p-8"><div data-slot="home-tab-column" className={HOME_TAB_COLUMN_CLASS}><Skeleton className="h-8 w-48" /></div></div>
  if (bots.isError && !bots.data) return <div className="flex min-h-0 flex-1 flex-col p-6"><div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex min-h-0 flex-1 flex-col`}><ConversationResolutionErrorFrame as="div" title="Could not load your bots." retrying={bots.isFetching} onRetry={() => { void bots.refetch() }} /></div></div>
  const machine = machines.machines.find(item => item.id === selected?.machineId)
  const matchesRequestedBot = Boolean(selected && (!requestedBotId || selected.id === requestedBotId))
  const filterKey = selected && requestedFilterId && matchesRequestedBot ? `${selected.id}:${requestedFilterId}` : null
  const activeHighlightedFilterId = filterKey && dismissedFilterKey !== filterKey ? requestedFilterId : undefined
  const handleSelectBot = (nextId: string) => {
    if (filterKey) setDismissedFilterKey(filterKey)
    selectBot(nextId)
  }
  const handleDismissFilterHighlight = () => {
    if (!filterKey) return
    setDismissedFilterKey(filterKey)
    onDismissFilterHighlight?.(selected?.id)
  }
  return (
    <BotPiiPanel bots={bots.bots} selectedId={selected?.id ?? ""} onSelect={handleSelectBot} emptyAction={<OpenBotsButton />}>
      {selected && machines.isPending ? <Skeleton className="h-20 w-full" />
        : selected && machine?.status === undefined ? <div role="status" className="flex flex-col items-start gap-3"><p className="text-sm text-muted-foreground">Could not confirm this machine’s status.</p><Button variant="outline" onClick={() => { void machines.refetch() }}>Retry</Button></div>
        : selected ? <BotPipeline key={`${owner}:${selected.id}:${selected.machineId}`} botId={selected.id} botName={selected.name} machineId={selected.machineId} online={isPresenceOnline(machine?.status)} highlightedFilterId={activeHighlightedFilterId} onDismissFilterHighlight={handleDismissFilterHighlight} /> : null}
    </BotPiiPanel>
  )
}
