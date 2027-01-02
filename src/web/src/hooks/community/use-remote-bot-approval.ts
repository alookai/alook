"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import * as m from "#paraglide/messages"
import { toast } from "sonner"
import { useTransientState } from "@/hooks/use-transient-state"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyTextToClipboard } from "@/lib/clipboard"
import type { RemoteMachineBotApprovalHandle } from "@/lib/owner-auth/owner-signer"

export type RemoteBotApprovalErrorKind =
  | "machine_unsupported"
  | "machine_offline"
  | "too_many_attempts"
  | "expired"
  | "generic"

export type RemoteBotApprovalState =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "waiting"; command: string; expiresAt: number; wrongCode?: boolean }
  | { phase: "error"; kind: RemoteBotApprovalErrorKind }

export type StartRemoteBotApprovalFn = (input: {
  machineId: string
  machineLabel: string
  onWrongCode?: (attemptsLeft: number) => void
}) => Promise<RemoteMachineBotApprovalHandle | null>

function classifyApprovalError(error: unknown): RemoteBotApprovalErrorKind | "silent" {
  const msg = error instanceof Error ? error.message : String(error ?? "")
  const lower = msg.toLowerCase()
  if (lower.includes("cancelled") || lower.includes("account session changed")) return "silent"
  if (lower.includes("machine_unsupported")) return "machine_unsupported"
  if (lower.includes("machine_offline") || lower.includes("not connected")) return "machine_offline"
  if (lower.includes("too many incorrect") || lower.includes("too_many_attempts")) return "too_many_attempts"
  if (lower.includes("timed out") || lower.includes("expired")) return "expired"
  return "generic"
}

export function formatApprovalCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${String(secs).padStart(2, "0")}`
}

function trackApprovalAction(
  name:
    | "owner_security.remote_bot_approve_start"
    | "owner_security.remote_bot_approve_complete"
    | "owner_security.remote_bot_approve_copy"
    | "owner_security.remote_bot_approve_cancel",
  outcome: "ok" | "error" | "cancelled",
  errorCode?: string,
) {
  trackAnalyticsEvent({
    kind: "interaction",
    name,
    surface: "machines",
    outcome,
    ...(errorCode ? { errorCode } : {}),
  })
}

export function useRemoteBotApproval({
  machineId,
  machineLabel,
  active,
  onApproved,
  startApproval,
  initialState,
}: {
  machineId: string
  machineLabel: string
  active: boolean
  onApproved?: () => void
  startApproval?: StartRemoteBotApprovalFn
  initialState?: RemoteBotApprovalState
}) {
  const [state, setState] = useState<RemoteBotApprovalState>(() => initialState ?? { phase: "idle" })
  const [prevActive, setPrevActive] = useState(active)
  const [copiedCommand, setCopiedCommand] = useTransientState<boolean>(2000, machineId)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const activeHandleRef = useRef<RemoteMachineBotApprovalHandle | null>(null)
  const runIdRef = useRef(0)

  if (prevActive !== active) {
    setPrevActive(active)
    if (!active && state.phase !== "idle") {
      setState({ phase: "idle" })
    }
  }

  const cancelActive = useCallback(() => {
    runIdRef.current += 1
    const handle = activeHandleRef.current
    activeHandleRef.current = null
    handle?.cancel()
  }, [])

  useEffect(() => {
    if (!active) {
      cancelActive()
    }
    return () => {
      cancelActive()
    }
  }, [active, cancelActive, machineId])

  const waitingExpiresAt = active && state.phase === "waiting" ? state.expiresAt : null
  useEffect(() => {
    if (waitingExpiresAt === null) return
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => clearInterval(timer)
  }, [waitingExpiresAt])

  const start = useCallback(async () => {
    cancelActive()
    const runId = runIdRef.current
    setState({ phase: "starting" })
    try {
      const startFn = startApproval
        ?? (await import("@/lib/owner-auth/owner-signer")).startRemoteMachineBotApproval
      const handle = await startFn({
        machineId,
        machineLabel,
        onWrongCode: () => {
          if (runIdRef.current !== runId) return
          setState((prev) => (prev.phase === "waiting" ? { ...prev, wrongCode: true } : prev))
        },
      })
      if (runIdRef.current !== runId) {
        handle?.cancel()
        return
      }
      if (!handle) {
        trackApprovalAction("owner_security.remote_bot_approve_start", "cancelled")
        setState({ phase: "idle" })
        return
      }
      trackApprovalAction("owner_security.remote_bot_approve_start", "ok")
      activeHandleRef.current = handle
      setNowMs(Date.now())
      setState({ phase: "waiting", command: handle.command, expiresAt: handle.expiresAt })
      void handle.promise.then(
        () => {
          if (runIdRef.current !== runId) return
          activeHandleRef.current = null
          trackApprovalAction("owner_security.remote_bot_approve_complete", "ok")
          setState({ phase: "idle" })
          toast.success(m.community_machines_bot_approve_toast_ok({ computer: machineLabel }))
          onApproved?.()
        },
        (err: unknown) => {
          if (runIdRef.current !== runId) return
          activeHandleRef.current = null
          const kind = classifyApprovalError(err)
          if (kind === "silent") {
            setState({ phase: "idle" })
            return
          }
          trackApprovalAction("owner_security.remote_bot_approve_complete", "error", kind)
          setState({ phase: "error", kind })
        },
      )
    } catch (err) {
      if (runIdRef.current !== runId) return
      const kind = classifyApprovalError(err)
      if (kind === "silent") {
        setState({ phase: "idle" })
        return
      }
      trackApprovalAction("owner_security.remote_bot_approve_start", "error", kind)
      setState({ phase: "error", kind })
    }
  }, [cancelActive, machineId, machineLabel, onApproved, startApproval])

  const cancel = useCallback(() => {
    cancelActive()
    setState({ phase: "idle" })
    trackApprovalAction("owner_security.remote_bot_approve_cancel", "ok")
  }, [cancelActive])

  const copyCommand = useCallback(async (command: string) => {
    try {
      await copyTextToClipboard(command)
      setCopiedCommand(true)
      trackApprovalAction("owner_security.remote_bot_approve_copy", "ok")
    } catch {
      trackApprovalAction("owner_security.remote_bot_approve_copy", "error", "copy_failed")
      toast.error(m.community_messages_copy_failed())
    }
  }, [setCopiedCommand])

  return {
    state,
    remainingMs: state.phase === "waiting" ? Math.max(0, state.expiresAt - nowMs) : 0,
    copiedCommand: Boolean(copiedCommand),
    start,
    cancel,
    copyCommand,
  }
}
