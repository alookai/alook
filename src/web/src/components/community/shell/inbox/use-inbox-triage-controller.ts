"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import type { QueryClient } from "@tanstack/react-query"
import { useCallback, useMemo, useRef } from "react"
import { toast } from "sonner"
import { useMachines } from "@/hooks/community/use-machines"
import { clearThreadOpenerReadHandoff } from "@/hooks/community/thread-opener-read-handoff"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import type { InboxTodo, UnreadDm, UnreadServer, UnreadWorkThread } from "@/lib/community/models/inbox"
import type { DM } from "@/lib/community/models/people"
import { startConversationNavigationWarmup } from "@/lib/community/navigation/conversation-navigation-warmup"
import { buildInboxUnreadEntries, groupInboxTodos } from "./inbox-unread-deck-entries"
import {
  muteInboxTriage,
  pickOnlineWorkMachine,
  useInboxTriageMuted,
  type InboxTriageProps,
} from "./inbox-unread-triage"

export function useInboxTriageController({
  queryClient,
  viewerId,
  inboxOpen,
  closeInbox,
  cancelPendingNavigation,
  invalidateReplyJump,
  pushInboxHref,
  unreadFeed,
  unreadDms,
  unreadWorkThreads,
  todos,
  dms,
}: {
  queryClient: QueryClient
  viewerId: string
  inboxOpen: boolean
  closeInbox: () => void
  cancelPendingNavigation: () => void
  invalidateReplyJump: () => void
  pushInboxHref: (href: string, prepare?: () => void) => void
  unreadFeed: readonly UnreadServer[]
  unreadDms: readonly UnreadDm[]
  unreadWorkThreads: readonly UnreadWorkThread[]
  todos: readonly InboxTodo[]
  dms: readonly DM[]
}): InboxTriageProps {
  const machinesQuery = useMachines({ enabled: inboxOpen })
  const triageMachine = useMemo(
    () => pickOnlineWorkMachine(machinesQuery.machines),
    [machinesQuery.machines],
  )
  const triageMuted = useInboxTriageMuted(viewerId)
  const [dismissedViewerId, setDismissedViewerId] = useAtom(useCreateAtom<string | null>(null))
  const [pending, setPending] = useAtom(useCreateAtom(false))
  const [error, setError] = useAtom(useCreateAtom<string | null>(null))
  const pendingRef = useRef(false)

  const onDismiss = useCallback(() => {
    setDismissedViewerId(viewerId)
    setError(null)
  }, [setDismissedViewerId, setError, viewerId])

  const onMute = useCallback(() => {
    muteInboxTriage(viewerId)
    setDismissedViewerId(viewerId)
    setError(null)
  }, [setDismissedViewerId, setError, viewerId])

  const onAccept = useCallback(() => {
    if (pendingRef.current) return
    const machine = pickOnlineWorkMachine(machinesQuery.machines)
    if (!machine) {
      const message = "Your machine is offline — reconnect it and try again."
      setError(message)
      toast.error(message)
      return
    }
    pendingRef.current = true
    setPending(true)
    setError(null)
    let navigated = false
    void (async () => {
      try {
        const { launchInboxTriageWorkThread } = await import("./inbox-unread-triage-launch")
        const { todosByChannel } = groupInboxTodos(todos)
        const unreadEntries = buildInboxUnreadEntries({
          workThreads: unreadWorkThreads,
          todos,
          dms: unreadDms,
          servers: unreadFeed,
          todosByChannel,
        })
        await launchInboxTriageWorkThread({
          queryClient,
          viewerId,
          machine,
          unreadEntries,
          dmsByChannelId: new Map(dms.map((dm) => [dm.id, dm])),
          onNavigateToThread: (channelId, href) => {
            navigated = true
            setDismissedViewerId(viewerId)
            invalidateReplyJump()
            closeInbox()
            cancelPendingNavigation()
            clearThreadOpenerReadHandoff(queryClient)
            pushInboxHref(href, () => {
              void startConversationNavigationWarmup(queryClient, {
                href,
                viewerId,
                channelId,
                scopeKind: "dm",
                expectedSurfaceKind: "work_thread",
              })
            })
          },
        })
      } catch (err) {
        if (navigated) {
          toastApiError(err, "Failed to send inbox triage prompt")
        } else {
          const message = getErrorMessage(err, "Couldn't start inbox triage. Try again.")
          setError(message)
          toastApiError(err, "Couldn't start inbox triage")
        }
      } finally {
        pendingRef.current = false
        setPending(false)
      }
    })()
  }, [
    cancelPendingNavigation,
    closeInbox,
    dms,
    invalidateReplyJump,
    machinesQuery.machines,
    pushInboxHref,
    queryClient,
    setDismissedViewerId,
    setError,
    setPending,
    todos,
    unreadDms,
    unreadFeed,
    unreadWorkThreads,
    viewerId,
  ])

  const available = Boolean(triageMachine) && !triageMuted && dismissedViewerId !== viewerId
  return useMemo<InboxTriageProps>(() => ({
    available,
    pending,
    error,
    onAccept,
    onDismiss,
    onMute,
  }), [available, error, onAccept, onDismiss, onMute, pending])
}
