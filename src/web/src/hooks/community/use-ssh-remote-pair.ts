"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import type { MachineSshEnrollErrorCode, MachineSshEnrollTarget } from "@alook/shared/analytics"
import { analyticsNowMs } from "@/lib/analytics-foundation"
import {
  activateSshRemotePair,
  prepareSshRemotePair,
  trackSshEnrollEvent,
  type SshPairErrorCode,
  type SshPairProgressEvent,
} from "@/lib/community/desktop-ssh-remote"

export type SshUiStepId = "connect" | "setup" | "start" | "online"

export type SshActiveTarget = {
  alias: string
  address: string
  target: string
  user?: string
  port?: number
  hasProxy?: boolean
  source: MachineSshEnrollTarget
  reconnectMachineId?: string
}

export type SshUiError = {
  code: SshPairErrorCode | "token_failed" | "unknown"
  recoveryCommand?: string
}

type SshEnrollmentFlow =
  | { kind: "idle" }
  | { kind: "progress"; runId: string; target: SshActiveTarget; activeStep: SshUiStepId; completed: boolean }
  | { kind: "error"; target: SshActiveTarget; error: SshUiError }

type ActiveRun = { id: string; source: MachineSshEnrollTarget; startedAt: number }

function mapStageToStep({ stage, status }: SshPairProgressEvent): SshUiStepId | null {
  if (stage === "confirm") return "connect"
  if (stage === "connect") return status === "ok" ? "setup" : "connect"
  if (stage === "install") return status === "ok" ? "start" : "setup"
  if (stage === "activate") return status === "ok" ? "online" : "start"
  return stage === "done" ? "online" : null
}

function recordOutcome(
  source: MachineSshEnrollTarget,
  outcome: "ok" | "error" | "cancelled",
  startedAt: number,
  errorCode?: MachineSshEnrollErrorCode,
) {
  trackSshEnrollEvent({ source, outcome, errorCode, durationMs: analyticsNowMs() - startedAt })
}

export function useSshRemotePair({
  connectedHostname,
  defaultMachineId,
  onEnsureToken,
}: {
  connectedHostname: string | null
  defaultMachineId?: string
  onEnsureToken: (targetMachineId?: string) => Promise<string | null>
}) {
  const [flow, setFlow] = useState<SshEnrollmentFlow>({ kind: "idle" })
  const runRef = useRef<ActiveRun | null>(null)
  const completedRunIdRef = useRef<string | null>(null)

  useEffect(() => () => { runRef.current = null }, [])

  const onlineComplete =
    flow.kind === "progress"
    && Boolean(connectedHostname)
    && (flow.activeStep === "start" || flow.activeStep === "online")
  const derivedFlow: SshEnrollmentFlow = onlineComplete
    ? { ...flow, activeStep: "online", completed: true }
    : flow

  useEffect(() => {
    if (!onlineComplete || flow.kind !== "progress" || completedRunIdRef.current === flow.runId) return
    completedRunIdRef.current = flow.runId
    const startedAt = runRef.current?.startedAt ?? analyticsNowMs()
    runRef.current = null
    recordOutcome(flow.target.source, "ok", startedAt)
  }, [flow, onlineComplete])

  const startConnection = useCallback(async (target: SshActiveTarget) => {
    const runId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `ssh-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const startedAt = analyticsNowMs()
    const isActive = () => runRef.current?.id === runId
    const setStep = (activeStep: SshUiStepId) => {
      setFlow((prev) => (prev.kind === "progress" && prev.runId === runId ? { ...prev, activeStep } : prev))
    }

    runRef.current = { id: runId, source: target.source, startedAt }
    setFlow({ kind: "progress", runId, target, activeStep: "connect", completed: false })

    const fail = (code: SshUiError["code"], recoveryCommand?: string) => {
      if (!isActive()) return
      runRef.current = null
      const cancelled = code === "cancelled"
      const error: SshUiError = recoveryCommand ? { code, recoveryCommand } : { code }
      setFlow(cancelled ? { kind: "idle" } : { kind: "error", target, error })
      recordOutcome(target.source, cancelled ? "cancelled" : "error", startedAt, code as MachineSshEnrollErrorCode)
    }

    const onProgress = (event: SshPairProgressEvent) => {
      if (!isActive() || event.runId !== runId) return
      const nextStep = mapStageToStep(event)
      if (nextStep) setStep(nextStep)
    }

    try {
      const machineId = target.reconnectMachineId ?? defaultMachineId
      const prepared = await prepareSshRemotePair(
        { target: target.target, runId, user: target.user, port: target.port, machineId },
        onProgress,
      )
      if (!isActive()) return
      if (!prepared.ok) return fail(prepared.errorCode ?? "unknown", prepared.recoveryCommand)

      setStep("start")
      const machineKey = await onEnsureToken(machineId)
      if (!isActive()) return
      if (!machineKey) return fail("token_failed")

      const activated = await activateSshRemotePair({ runId, machineKey, machineId }, onProgress)
      if (!isActive()) return
      if (!activated.ok) return fail(activated.errorCode ?? "activation_failed", activated.recoveryCommand)
      setStep("online")
    } catch {
      fail("unknown")
    }
  }, [defaultMachineId, onEnsureToken])

  const reset = useCallback((recordCancel = false) => {
    const active = runRef.current
    if (recordCancel && active) recordOutcome(active.source, "cancelled", active.startedAt, "cancelled")
    runRef.current = null
    setFlow({ kind: "idle" })
  }, [])

  return { flow: derivedFlow, startConnection, cancel: () => reset(true), reset: () => reset(false) }
}
