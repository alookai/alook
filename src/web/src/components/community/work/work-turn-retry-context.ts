"use client"

import { createContext, useContext } from "react"

export type WorkTurnRetryContextValue = {
  retryableMessageId: string | null
  disabled: boolean
  disabledReason?: string
  onRetry: () => void
  workspaceCwd?: string | null
}

export const WorkTurnRetryContext = createContext<WorkTurnRetryContextValue | null>(null)

export function useWorkTurnRetry(): WorkTurnRetryContextValue | null {
  return useContext(WorkTurnRetryContext)
}
