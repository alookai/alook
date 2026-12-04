"use client"

import { createContext, useContext, useMemo, type ReactNode } from "react"

type MessagePaneNavigation = {
  channelId: string
  jumpToSeq: (seq: number) => void
}

const MessagePaneNavigationContext = createContext<MessagePaneNavigation | null>(null)

export function MessagePaneNavigationProvider({
  channelId,
  jumpToSeq,
  children,
}: {
  channelId: string
  jumpToSeq: (seq: number) => void
  children?: ReactNode
}) {
  const value = useMemo(() => ({ channelId, jumpToSeq }), [channelId, jumpToSeq])
  return (
    <MessagePaneNavigationContext.Provider value={value}>
      {children}
    </MessagePaneNavigationContext.Provider>
  )
}

export function useMessagePaneNavigation(): MessagePaneNavigation | null {
  return useContext(MessagePaneNavigationContext)
}
