"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import type { QueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef } from "react"
import { toast } from "sonner"
import { useMachines } from "@/hooks/community/use-machines"
import { clearThreadOpenerReadHandoff } from "@/hooks/community/thread-opener-read-handoff"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import type { InboxTodo, UnreadDm, UnreadServer, UnreadWorkThread } from "@/lib/community/models/inbox"
import type { DM } from "@/lib/community/models/people"
import { startConversationNavigationWarmup } from "@/lib/community/navigation/conversation-navigation-warmup"
import { buildInboxUnreadEntries, groupInboxTodos } from "@/components/community/shell/inbox/inbox-unread-deck-entries"
import { muteInboxTriage, pickOnlineWorkMachine, useInboxTriageMuted, type InboxTriageProps } from "@/components/community/shell/inbox/inbox-unread-triage"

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
  const triageMachine = useMemo(() => pickOnlineWorkMachine(machinesQuery.machines), [machinesQuery.machines])
  const triageMuted = useInboxTriageMuted(viewerId)
  const [dismissedViewerId, setDismissedViewerId] = useAtom(useCreateAtom<string | null>(null))
  const [pendingViewerId, setPendingViewerId] = useAtom(useCreateAtom<string | null>(null))
  const [errorState, setErrorState] = useAtom(useCreateAtom<{ viewerId: string; message: string } | null>(null))
  const pendingViewerRef = useRef<string | null>(null)
  const mountedRef = useRef(true)
  const requestGenRef = useRef(0)

  const latestRef = useLatestRef({
    viewerId,
    machines: machinesQuery.machines,
    unreadFeed,
    unreadDms,
    unreadWorkThreads,
    todos,
    dms,
    closeInbox,
    cancelPendingNavigation,
    invalidateReplyJump,
    pushInboxHref,
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestGenRef.current += 1
      pendingViewerRef.current = null
    }
  }, [])

  useEffect(() => {
    requestGenRef.current += 1
    pendingViewerRef.current = null
    setPendingViewerId(null)
    setErrorState(null)
  }, [setErrorState, setPendingViewerId, viewerId])

  const onDismiss = useCallback(() => {
    setDismissedViewerId(latestRef.current.viewerId)
    setErrorState(null)
  }, [latestRef, setDismissedViewerId, setErrorState])

  const onMute = useCallback(() => {
    const activeViewerId = latestRef.current.viewerId
    muteInboxTriage(activeViewerId)
    setDismissedViewerId(activeViewerId)
    setErrorState(null)
  }, [latestRef, setDismissedViewerId, setErrorState])

  const onAccept = useCallback(() => {
    const snapshot = latestRef.current
    const launchViewerId = snapshot.viewerId
    if (pendingViewerRef.current === launchViewerId) return
    const machine = pickOnlineWorkMachine(snapshot.machines)
    if (!machine) {
      const message = "Your machine is offline — reconnect it and try again."
      setErrorState({ viewerId: launchViewerId, message })
      toast.error(message)
      return
    }
    const gen = ++requestGenRef.current
    const isStale = () =>
      !mountedRef.current || requestGenRef.current !== gen || latestRef.current.viewerId !== launchViewerId

    pendingViewerRef.current = launchViewerId
    setPendingViewerId(launchViewerId)
    setErrorState(null)
    let navigated = false

    void (async () => {
      try {
        const { launchInboxTriageWorkThread } = await import("@/components/community/shell/inbox/inbox-unread-triage-launch")
        if (isStale()) return
        const { todosByChannel } = groupInboxTodos(snapshot.todos)
        const unreadEntries = buildInboxUnreadEntries({
          workThreads: snapshot.unreadWorkThreads,
          todos: snapshot.todos,
          dms: snapshot.unreadDms,
          servers: snapshot.unreadFeed,
          todosByChannel,
        })
        await launchInboxTriageWorkThread({
          queryClient,
          viewerId: launchViewerId,
          machine,
          unreadEntries,
          dmsByChannelId: new Map(snapshot.dms.map((dm) => [dm.id, dm])),
          isStale,
          onNavigateToThread: (channelId, href) => {
            if (isStale()) return
            const current = latestRef.current
            navigated = true
            setDismissedViewerId(launchViewerId)
            current.invalidateReplyJump()
            current.closeInbox()
            current.cancelPendingNavigation()
            clearThreadOpenerReadHandoff(queryClient)
            current.pushInboxHref(href, () => {
              void startConversationNavigationWarmup(queryClient, {
                href,
                viewerId: launchViewerId,
                channelId,
                scopeKind: "dm",
                expectedSurfaceKind: "work_thread",
              })
            })
          },
        })
      } catch (err) {
        if (isStale()) return
        if (navigated) toastApiError(err, "Failed to send inbox triage prompt")
        else {
          setErrorState({ viewerId: launchViewerId, message: getErrorMessage(err, "Couldn't start inbox triage. Try again.") })
          toastApiError(err, "Couldn't start inbox triage")
        }
      } finally {
        if (!isStale()) {
          pendingViewerRef.current = null
          setPendingViewerId(null)
        }
      }
    })()
  }, [latestRef, queryClient, setDismissedViewerId, setErrorState, setPendingViewerId])

  const available = Boolean(triageMachine) && !triageMuted && dismissedViewerId !== viewerId
  const pending = pendingViewerId === viewerId
  const error = errorState?.viewerId === viewerId ? errorState.message : null
  return useMemo<InboxTriageProps>(() => ({ available, pending, error, onAccept, onDismiss, onMute }), [available, error, onAccept, onDismiss, onMute, pending])
}
