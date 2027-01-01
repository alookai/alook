"use client"

import { Component, type ErrorInfo, type ReactNode } from "react"
import { common_action_reload } from "#paraglide/messages/common_action_reload"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { errors_lazy_display_failed } from "#paraglide/messages/errors_lazy_display_failed"
import { errors_lazy_load_failed } from "#paraglide/messages/errors_lazy_load_failed"
import { errors_lazy_this_view } from "#paraglide/messages/errors_lazy_this_view"
import { tools_shell_dismiss } from "#paraglide/messages/tools_shell_dismiss"
import { Button } from "@/components/ui/button"
import { toLazyStallStage, useReportLazyFeedbackFailure } from "@/hooks/use-client-error-telemetry"
import { discoverDocumentUpdate, isChunkLoadError } from "./business-schema-lifecycle"
import { reportClientError } from "./client-errors"
import type { ViewRecovery } from "./view-recovery"

export type LoadControl = {
  active?: boolean
  inactive?: ReactNode
  scope?: string
  fallback?: ReactNode
  onFailure?: () => void
  dismiss?: () => void
  reload?: () => void
  onSlow?: () => void
  wrapReady?: (content: ReactNode) => ReactNode
  wrapStatus?: (status: ReactNode) => ReactNode
}

type FeedbackProps = {
  control: LoadControl
  phase: "failed" | "render"
  retry: () => void
  error?: unknown
  elapsedMs?: number
  recoveryAttempt?: number
  view?: typeof ViewRecovery
  compact?: boolean
  stage?: string
  displayLabel?: () => string
}

export function LazyFeedback({
  control,
  phase,
  retry,
  error,
  elapsedMs,
  recoveryAttempt,
  view: Recovery,
  compact,
  stage,
  displayLabel,
}: FeedbackProps) {
  const { dismiss, wrapStatus } = control
  const telemetryLabel = stage ?? "view"
  const resolvedLabel = displayLabel ? displayLabel() : errors_lazy_this_view()
  const failureState = {
    stallStage: toLazyStallStage(stage),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(recoveryAttempt !== undefined ? { recoveryAttempt } : {}),
  }
  useReportLazyFeedbackFailure(phase, stage, error, { elapsedMs, recoveryAttempt })
  const hasError = error !== undefined && error !== null
  const handleRetry = () => {
    reportClientError(hasError ? error : `Lazy fallback retry: ${telemetryLabel}`, {
      kind: "ui_retry",
      boundary: "lazy_feedback",
      code: "try_again",
      noStack: !hasError,
      state: failureState,
      force: true,
    })
    retry()
  }
  if (Recovery) return <Recovery compact={compact} chunk={phase === "failed"} retry={handleRetry} />
  const message = phase === "render"
    ? errors_lazy_display_failed()
    : errors_lazy_load_failed({ label: resolvedLabel })
  if (control.reload) {
    const handleReload = () => {
      reportClientError(hasError ? error : `Lazy fallback reload: ${telemetryLabel}`, {
        kind: "ui_retry",
        boundary: "lazy_feedback",
        code: "reload",
        noStack: !hasError,
        state: failureState,
        force: true,
      })
      control.reload?.()
    }
    const entry = (
      <div role="alert" data-slot="lazy-feedback-error" className="pointer-events-auto flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <p>{message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" variant="outline" onClick={handleRetry}>{common_action_try_again()}</Button>
          <Button type="button" variant="outline" onClick={handleReload}>{common_action_reload()}</Button>
        </div>
      </div>
    )
    return wrapStatus ? wrapStatus(entry) : entry
  }
  const status = (
    <div className="pointer-events-auto flex flex-col items-center justify-center gap-2 p-3 text-center text-xs text-muted-foreground">
      <span role="alert" data-slot="community-chunk-load-error">{message}</span>
      <div className="flex flex-wrap justify-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={handleRetry}>{common_action_try_again()}</Button>
        {dismiss && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>{tools_shell_dismiss()}</Button>}
      </div>
    </div>
  )
  return wrapStatus ? wrapStatus(status) : status
}

type RenderBoundaryProps = {
  children: ReactNode
  control: LoadControl
  silent?: boolean
  placeholder?: ReactNode
  stage?: string
  displayLabel?: () => string
}
type RenderBoundaryState = { failed: boolean; chunk: boolean; prevScope?: string; prevActive?: boolean }

export class LazyRenderBoundary extends Component<RenderBoundaryProps, RenderBoundaryState> {
  private lastError: Error | null = null

  state: RenderBoundaryState = {
    failed: false,
    chunk: false,
    prevScope: this.props.control.scope,
    prevActive: this.props.control.active,
  }

  static getDerivedStateFromError(error: unknown): Partial<RenderBoundaryState> {
    return { failed: true, chunk: isChunkLoadError(error) }
  }

  static getDerivedStateFromProps(props: RenderBoundaryProps, state: RenderBoundaryState): Partial<RenderBoundaryState> | null {
    const scopeChanged = props.control.scope !== state.prevScope
    const reopened = props.control.active !== false && state.prevActive === false
    if (scopeChanged || reopened) {
      return { failed: false, chunk: false, prevScope: props.control.scope, prevActive: props.control.active }
    }
    if (props.control.active !== state.prevActive) {
      return { prevActive: props.control.active }
    }
    return null
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.lastError = error
    reportClientError(error, {
      kind: isChunkLoadError(error) ? "chunk_load" : "react_boundary",
      boundary: "lazy_render_boundary",
      componentStack: errorInfo.componentStack,
      ...(this.props.stage ? { state: { stallStage: toLazyStallStage(this.props.stage) } } : {}),
    })
    if (isChunkLoadError(error)) {
      void discoverDocumentUpdate({ reloadIfClean: true, force: true })
    }
  }

  render() {
    if (!this.state.failed) return this.props.children
    if (this.props.silent) return this.props.placeholder ?? null
    if (this.props.control.active === false) return null
    return (
      <LazyFeedback
        control={this.props.control}
        stage={this.props.stage}
        displayLabel={this.props.displayLabel}
        phase={this.state.chunk ? "failed" : "render"}
        error={this.lastError}
        retry={() => {
          this.lastError = null
          this.setState({ failed: false, chunk: false })
        }}
      />
    )
  }
}
