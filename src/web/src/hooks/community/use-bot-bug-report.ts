"use client"

import * as m from "#paraglide/messages"
import { useEffect } from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import { useCreateStore, useSelector } from "@tanstack/react-store"
import { useCommunityViewSource } from "./use-community-view-source"
import { useCommunityMutationOrigin } from "./community-origin"
import { webSdk } from "@/lib/alook-sdk"
import { isOwnerSignCancelled, withOwnerSign, type OwnerSignSpec } from "@/lib/owner-auth/egress-stub"
import { resolveBotForOwnerSign } from "./resolve-bot-sign-meta"

import { ApiError, getErrorDomainCode } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import {
  DiagnosticReportFailureCodeSchema,
  type DiagnosticReportFailureCode,
} from "@alook/shared"

export const BUG_REPORT_POLL_INTERVAL_MS = 1_000
const BUG_REPORT_GC_TIME_MS = 5 * 60_000

const CLIENT_ERROR_CODES = [
  "rate_limited",
  "target_unavailable",
  "nonce_conflict",
  "network_error",
] as const

type BugReportClientErrorCode = (typeof CLIENT_ERROR_CODES)[number]

export type BugReportUiErrorCode = DiagnosticReportFailureCode | BugReportClientErrorCode

export type BugReportPhase =
  | "confirm"
  | "submitting"
  | "collecting"
  | "uploaded"
  | "failed"
  | "timeout"

export type OwnerBugReport = {
  reportId: string
  status: "pending" | "uploaded" | "failed"
  deadlineAt: number
  completedAt: number | null
  failureCode: DiagnosticReportFailureCode | null
  objectExpired: boolean
}

export type BugReportState = {
  phase: BugReportPhase
  terminal: boolean
  clientNonce: string | null
  reportId: string | null
  deadlineAt: number | null
  completedAt: number | null
  errorCode: BugReportUiErrorCode | null
  objectExpired: boolean
}

export const initialBugReportState: BugReportState = {
  phase: "confirm",
  terminal: false,
  clientNonce: null,
  reportId: null,
  deadlineAt: null,
  completedAt: null,
  errorCode: null,
  objectExpired: false,
}

type CreateBugReportFailureAction =
  | { type: "create_error" }
  | { type: "create_rejected"; code: BugReportClientErrorCode }

type BugReportFailure =
  | CreateBugReportFailureAction
  | { type: "invalid_payload" }
  | { type: "deadline" }

const ERROR_MESSAGE_GETTERS: Record<BugReportUiErrorCode, () => string> = {
  offline: m.community_bots_bug_report_err_offline,
  timeout: m.community_bots_bug_report_err_timeout,
  upload_conflict: m.community_bots_bug_report_err_upload_conflict,
  invalid_upload: m.community_bots_bug_report_err_invalid_upload,
  diagnostics_unavailable: m.community_bots_bug_report_err_unavailable,
  collector_busy: m.community_bots_bug_report_err_collector_busy,
  bot_not_bound: m.community_bots_bug_report_err_not_bound,
  collection_failed: m.community_bots_bug_report_err_collection_failed,
  local_artifact_invalid: m.community_bots_bug_report_err_artifact_invalid,
  bundle_too_large: m.community_bots_bug_report_err_too_large,
  upload_failed: m.community_bots_bug_report_err_upload_failed,
  internal_error: m.community_bots_bug_report_err_internal,
  rate_limited: m.community_bots_bug_report_err_rate_limited,
  target_unavailable: m.community_bots_bug_report_err_target_unavailable,
  nonce_conflict: m.community_bots_bug_report_err_nonce_conflict,
  network_error: m.community_bots_bug_report_err_network,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isServerFailureCode(value: unknown): value is DiagnosticReportFailureCode {
  return DiagnosticReportFailureCodeSchema.safeParse(value).success
}

function isClientErrorCode(value: unknown): value is BugReportClientErrorCode {
  return typeof value === "string"
    && (CLIENT_ERROR_CODES as readonly string[]).includes(value)
}

function isUiErrorCode(value: unknown): value is BugReportUiErrorCode {
  return isClientErrorCode(value) || isServerFailureCode(value)
}

export function createActionFromApiError(error: unknown): CreateBugReportFailureAction {
  const domain = getErrorDomainCode(error)
  if (domain === "rate_limited") return { type: "create_rejected", code: "rate_limited" }
  if (domain === "diagnostic_target_unavailable") {
    return { type: "create_rejected", code: "target_unavailable" }
  }
  if (domain === "diagnostic_nonce_conflict") {
    return { type: "create_rejected", code: "nonce_conflict" }
  }
  if (error instanceof ApiError) {
    if (error.isNetworkError || error.status === 0) {
      return { type: "create_rejected", code: "network_error" }
    }
    if (error.isRateLimit) return { type: "create_rejected", code: "rate_limited" }
    if (error.status === 404) return { type: "create_rejected", code: "target_unavailable" }
    if (error.status === 409) return { type: "create_rejected", code: "nonce_conflict" }
  }
  return { type: "create_error" }
}

function isCreateRejectedTerminal(code: BugReportClientErrorCode): boolean {
  return code === "rate_limited" || code === "nonce_conflict"
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function projectOwnerBugReport(value: unknown): OwnerBugReport | null {
  if (!isRecord(value)) return null
  if (typeof value.reportId !== "string" || !value.reportId.startsWith("dbr_")) return null
  if (value.status !== "pending" && value.status !== "uploaded" && value.status !== "failed") {
    return null
  }
  if (!isTimestamp(value.deadlineAt) || typeof value.objectExpired !== "boolean") return null
  if (value.completedAt !== null && value.completedAt !== undefined && !isTimestamp(value.completedAt)) {
    return null
  }
  if (value.failureCode !== null && value.failureCode !== undefined && !isServerFailureCode(value.failureCode)) {
    return null
  }
  if (value.status === "failed" && !isServerFailureCode(value.failureCode)) return null
  if (value.status !== "failed" && value.failureCode !== null && value.failureCode !== undefined) {
    return null
  }

  return {
    reportId: value.reportId,
    status: value.status,
    deadlineAt: value.deadlineAt,
    completedAt: value.completedAt ?? null,
    failureCode: value.failureCode ?? null,
    objectExpired: value.objectExpired,
  }
}

export function bugReportErrorMessage(code: unknown): string {
  return isUiErrorCode(code) ? ERROR_MESSAGE_GETTERS[code]() : ERROR_MESSAGE_GETTERS.internal_error()
}

export function startBugReportAttempt(
  state: BugReportState,
  randomUUID: () => string = () => globalThis.crypto.randomUUID(),
): BugReportState {
  if (state.phase === "submitting" || state.phase === "collecting") return state
  if (!state.terminal && state.clientNonce) {
    return { ...state, phase: "submitting", errorCode: null }
  }
  return {
    ...initialBugReportState,
    phase: "submitting",
    clientNonce: randomUUID(),
  }
}

function stateForReport(state: BugReportState, report: OwnerBugReport): BugReportState {
  const shared = {
    ...state,
    reportId: report.reportId,
    deadlineAt: report.deadlineAt,
    completedAt: report.completedAt,
    errorCode: report.failureCode,
    objectExpired: report.objectExpired,
  }
  if (report.status === "pending") {
    return { ...shared, phase: "collecting", terminal: false }
  }
  if (report.status === "uploaded") {
    return { ...shared, phase: "uploaded", terminal: true }
  }
  return {
    ...shared,
    phase: report.failureCode === "timeout" ? "timeout" : "failed",
    terminal: true,
  }
}

function applyBugReportFailure(state: BugReportState, action: BugReportFailure): BugReportState {
  if (action.type === "create_error") {
    return { ...state, phase: "failed", terminal: false, errorCode: "internal_error" }
  }
  if (action.type === "create_rejected") {
    return {
      ...state,
      phase: "failed",
      terminal: isCreateRejectedTerminal(action.code),
      errorCode: action.code,
    }
  }
  if (action.type === "invalid_payload") {
    return { ...state, phase: "failed", terminal: true, errorCode: "internal_error" }
  }
  return { ...state, phase: "timeout", terminal: true, errorCode: "timeout" }
}


function reportFromEnvelope(value: unknown): OwnerBugReport | null {
  if (!isRecord(value)) return null
  return projectOwnerBugReport(value.report)
}

class InvalidBugReportPayloadError extends Error {}

export function useBotBugReport({ agentId, open }: { agentId: string; open: boolean }) {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  const source = useCommunityViewSource(`bug-report:${agentId}`)
  const attempt = useCreateStore({ nonce: null as string | null, expiredReportId: null as string | null })
  const intent = useSelector(attempt, (state) => state)
  const createKey = ["community", "bug-report-create", agentId] as const
  const creation = useMutation({
    mutationKey: createKey,
    mutationFn: async ({ nonce, token, assert }: { nonce: string; token: ReturnType<typeof origin.begin>["token"]; assert: ReturnType<typeof source.capture> }) => {
      assert()
      const machineId = (await resolveBotForOwnerSign(queryClient, agentId))?.machineId
      assert()
      const spec: OwnerSignSpec | null = machineId
        ? {
          kind: "control", scope: "diagnostics:collect", machineId,
          payload: { type: "diagnostics:collect", agentId, clientNonce: nonce },
        }
        : null
      const response = await origin.runWith(
        token,
        (options) => webSdk.bots.createDiagnosticsReport(agentId, nonce, withOwnerSign(options, spec)),
        { signal: assert.signal, assertActive: assert },
      )
      assert()
      const report = reportFromEnvelope(response)
      if (!report) throw new InvalidBugReportPayloadError("Invalid diagnostics response")
      const key = communityKeys.bugReport(report.reportId)
      const resource = queryClient.getQueryCache().build<OwnerBugReport>(queryClient, { queryKey: key, gcTime: BUG_REPORT_GC_TIME_MS })
      if (!resource.state.data) resource.setData(report)
      origin.assert(token)
      return { nonce, reportId: report.reportId }
    },
  })
  const resetCreation = creation.reset
  const reportId = creation.data?.nonce === intent.nonce ? creation.data.reportId : null
  const polling = open && !!reportId && intent.expiredReportId !== reportId
  const statusQuery = useQuery<OwnerBugReport>({
    queryKey: communityKeys.bugReport(reportId ?? "inactive"), subscribed: polling,
    gcTime: BUG_REPORT_GC_TIME_MS,
    enabled: (query) => polling && query.state.data?.status === "pending" && Date.now() < query.state.data.deadlineAt && !(query.state.error instanceof InvalidBugReportPayloadError),
    retry: false,
    queryFn: async ({ signal }) => {
      const token = origin.begin().token
      const response = await origin.runWith(
        token,
        (options) => webSdk.bots.getDiagnosticsReport(reportId!, { ...options, method: "GET" }),
        { signal },
      )
      origin.assert(token)
      const report = reportFromEnvelope(response)
      if (!report) throw new InvalidBugReportPayloadError("Invalid diagnostics response")
      return report
    },
    refetchInterval: (query) => {
      const report = query.state.data
      return polling && !(query.state.error instanceof InvalidBugReportPayloadError) && report?.status === "pending" && Date.now() < report.deadlineAt ? BUG_REPORT_POLL_INTERVAL_MS : false
    },
  })
  let state: BugReportState = { ...initialBugReportState, clientNonce: intent.nonce }
  if (creation.variables?.nonce === intent.nonce) {
    if (creation.isPending) state = { ...state, phase: "submitting" }
    else if (
      creation.error
      && !(creation.error instanceof DOMException && creation.error.name === "AbortError")
      && !isOwnerSignCancelled(creation.error)
    ) {
      state = applyBugReportFailure(state, creation.error instanceof InvalidBugReportPayloadError ? { type: "invalid_payload" } : createActionFromApiError(creation.error))
    }
  }
  if (statusQuery.data && statusQuery.data.reportId === reportId) state = stateForReport(state, statusQuery.data)
  if (statusQuery.error instanceof InvalidBugReportPayloadError) state = applyBugReportFailure(state, { type: "invalid_payload" })
  if (intent.expiredReportId === reportId && state.phase === "collecting") state = applyBugReportFailure(state, { type: "deadline" })
  useEffect(() => {
    const report = statusQuery.data
    if (!open || !report || report.status !== "pending") return
    const assert = source.tryCapture()
    if (!assert) return
    const expire = () => {
      try { assert.assertOwner() } catch { return }
      attempt.setState((state) => ({ ...state, expiredReportId: report.reportId }))
    }
    const remaining = report.deadlineAt - Date.now()
    if (remaining <= 0) { expire(); return }
    const timer = setTimeout(expire, remaining)
    return () => clearTimeout(timer)
  }, [open, statusQuery.data, source, attempt])
  useEffect(() => {
    if (open || !state.terminal) return
    attempt.setState(() => ({ nonce: null, expiredReportId: null }))
    resetCreation()
  }, [open, state.terminal, attempt, resetCreation])
  const confirm = async () => {
    if (state.phase === "submitting" || state.phase === "collecting") return
    if (queryClient.getMutationCache().findAll({ mutationKey: createKey, status: "pending" }).length) return
    try {
      const assert = source.capture(), token = origin.begin().token
      assert()
      const started = startBugReportAttempt({ ...state, clientNonce: attempt.get().nonce })
      if (!started.clientNonce) return
      attempt.setState(() => ({ nonce: started.clientNonce, expiredReportId: null }))
      await creation.mutateAsync({ nonce: started.clientNonce, token, assert })
    }
    catch {}
  }
  return { state, confirm }
}
