import { useCallback, useRef, useState } from "react"
import { isSelfBotFriendship } from "@alook/shared"

export type FriendConfirmKind = "remove" | "block"

export interface FriendConfirmTarget {
  id: string
  userId?: string
  name: string
}

export function useFriendActionConfirm<T extends FriendConfirmTarget>({
  friends,
  onRemoveFriend,
  onBlock,
}: {
  friends: readonly T[]
  onRemoveFriend?: (id: string) => void | Promise<unknown>
  onBlock?: (id: string) => void | Promise<unknown>
}) {
  const [pendingAction, setPendingAction] = useState<{ kind: FriendConfirmKind; friend: T } | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const confirmBusyRef = useRef(false)

  const activeAction = pendingAction
    && (confirmBusy || friends.some((friend) => friend.id === pendingAction.friend.id))
    ? pendingAction
    : null

  const requestAction = useCallback((kind: FriendConfirmKind, friend: T) => {
    if (isSelfBotFriendship(friend.id) || confirmBusyRef.current) return
    setPendingAction({ kind, friend })
  }, [])

  const closeAction = useCallback(() => {
    if (!confirmBusyRef.current) setPendingAction(null)
  }, [])

  const runConfirmedAction = useCallback(async () => {
    if (!activeAction || confirmBusyRef.current) return
    confirmBusyRef.current = true
    setConfirmBusy(true)
    try {
      if (activeAction.kind === "remove") {
        await onRemoveFriend?.(activeAction.friend.id)
      } else {
        await onBlock?.(activeAction.friend.userId ?? activeAction.friend.id)
      }
      setPendingAction(null)
    } catch {
      // Caller surfaces the API error; keep the dialog interactive for retry/cancel.
    } finally {
      confirmBusyRef.current = false
      setConfirmBusy(false)
    }
  }, [activeAction, onBlock, onRemoveFriend])

  return { activeAction, confirmBusy, requestAction, closeAction, runConfirmedAction }
}
