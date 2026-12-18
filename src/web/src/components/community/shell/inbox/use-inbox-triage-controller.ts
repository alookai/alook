"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import type { QueryClient } from "@tanstack/react-query"
import { useCallback, useMemo, useRef } from "react"
import { toast } from "sonner"
import { useMachines } from "@/hooks/community/use-machines"
import { clearThreadOpenerReadHandoff } from "@/hooks/community/thread-opener-read-handoff"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useMountGeneration } from "@/hooks/use-mount-generation"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { startConversationNavigationWarmup } from "@/lib/community/navigation/conversation-navigation-warmup"
import { muteInboxTriage, pickOnlineWorkMachine, useInboxTriageMuted, type InboxTriageProps } from "./inbox-unread-triage"

export function useInboxTriageController({
  queryClient,
  viewerId,
  inboxOpen,
  closeInbox,
  cancelPendingNavigation,
  invalidateReplyJump,
  pushInboxHref,
}: {
  queryClient: QueryClient
  viewerId: string
  inboxOpen: boolean
  closeInbox: () => void
  cancelPendingNavigation: () => void
  invalidateReplyJump: () => void
  pushInboxHref: (href: string, prepare?: () => void) => void
}): InboxTriageProps {
  const machinesQuery = useMachines({ enabled: inboxOpen })
  const triageMachine = useMemo(() => pickOnlineWorkMachine(machinesQuery.machines), [machinesQuery.machines])
  const triageMuted = useInboxTriageMuted(viewerId)
  const [dismissedViewerId, setDismissedViewerId] = useAtom(useCreateAtom<string | null>(null))
  const [pendingViewerId, setPendingViewerId] = useAtom(useCreateAtom<string | null>(null))
  const [errorState, setErrorState] = useAtom(useCreateAtom<{ viewerId: string; message: string } | null>(null))
  const pendingViewerRef = useRef<string | null>(null)

  const latestRef = useLatestRef({
    viewerId,
    machines: machinesQuery.machines,
    closeInbox,
    cancelPendingNavigation,
    invalidateReplyJump,
    pushInboxHref,
  })

  const beginRequest = useMountGeneration(viewerId, () => {
    pendingViewerRef.current = null
    setPendingViewerId(null)
    setErrorState(null)
  })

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
    const isGenerationStale = beginRequest()
    const isStale = () => isGenerationStale() || latestRef.current.viewerId !== launchViewerId

    pendingViewerRef.current = launchViewerId
    setPendingViewerId(launchViewerId)
    setErrorState(null)
    let navigated = false

    void (async () => {
      try {
        const { launchInboxTriageWorkThread } = await import("./inbox-unread-triage-launch")
        if (isStale()) return
        await launchInboxTriageWorkThread({
          queryClient,
          viewerId: launchViewerId,
          machine,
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
  }, [beginRequest, latestRef, queryClient, setDismissedViewerId, setErrorState, setPendingViewerId])

  const available = Boolean(triageMachine) && !triageMuted && dismissedViewerId !== viewerId
  const pending = pendingViewerId === viewerId
  const error = errorState?.viewerId === viewerId ? errorState.message : null
  return useMemo<InboxTriageProps>(() => ({ available, pending, error, onAccept, onDismiss, onMute }), [available, error, onAccept, onDismiss, onMute, pending])
}
