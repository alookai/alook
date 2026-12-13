"use client"

import { useCallback, useState } from "react"

export function useRequestedBotSelection(
  requestedBotId: string | undefined,
  onSelectBot?: (id: string) => void,
) {
  const [state, setState] = useState<{
    request: string | undefined
    chosenId: string
  }>(() => ({
    request: requestedBotId,
    chosenId: requestedBotId ?? "",
  }))

  if (state.request !== requestedBotId) {
    setState({
      request: requestedBotId,
      chosenId: requestedBotId ?? "",
    })
  }

  const chosenId = state.request === requestedBotId ? state.chosenId : (requestedBotId ?? "")

  const selectBot = useCallback((nextId: string) => {
    setState({ request: requestedBotId, chosenId: nextId })
    onSelectBot?.(nextId)
  }, [onSelectBot, requestedBotId])

  return { chosenId, selectBot }
}
