"use client"

import { Component, type ErrorInfo, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { useHasDocumentUpdate } from "@/hooks/use-auto-reload-blocker"
import { useReportLazyFeedbackFailure } from "@/hooks/use-client-error-telemetry"
import { discoverDocumentUpdate, isChunkLoadError, reloadForLatestDocument } from "./business-schema-lifecycle"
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
  view?: typeof ViewRecovery
  compact?: boolean
  label?: string
}

export function LazyFeedback({ control, phase, retry, error, view: Recovery, compact, label = "this view" }: FeedbackProps) {
  const { dismiss, wrapStatus } = control
  const hasDocumentUpdate = useHasDocumentUpdate()
  useReportLazyFeedbackFailure(phase, label, error)
  if (Recovery) return <Recovery compact={compact} chunk={phase === "failed"} retry={retry} />
  const updateAvailable = phase === "failed" && hasDocumentUpdate
  const message = phase === "render"
    ? "Couldn’t display this content."
    : updateAvailable
      ? "A newer version is available."
      : `Couldn't load ${label}.`
  const hasError = error !== undefined && error !== null
  const handleRetry = () => {
    reportClientError(hasError ? error : `Lazy fallback retry: ${label}`, {
      kind: "ui_retry",
      boundary: "lazy_feedback",
      code: "try_again",
      noStack: !hasError,
      force: true,
    })
    retry()
  }
  const handleReload = () => {
    reportClientError(hasError ? error : `Lazy fallback reload: ${label}`, {
      kind: "ui_retry",
      boundary: "lazy_feedback",
      code: "reload",
      noStack: !hasError,
      force: true,
    })
    if (updateAvailable || !control.reload) void reloadForLatestDocument()
    else control.reload()
  }
  if (control.reload) {
    const entry = (
      <div role="alert" data-slot="lazy-feedback-error" className="pointer-events-auto flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <p>{message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          {!updateAvailable && <Button type="button" variant="outline" onClick={handleRetry}>Try again</Button>}
          <Button type="button" variant={updateAvailable ? "default" : "outline"} onClick={handleReload}>Reload</Button>
        </div>
      </div>
    )
    return wrapStatus ? wrapStatus(entry) : entry
  }
  const status = (
    <div className="pointer-events-auto flex flex-col items-center justify-center gap-2 p-3 text-center text-xs text-muted-foreground">
      <span role="alert" data-slot="community-chunk-load-error">{message}</span>
      <div className="flex flex-wrap justify-center gap-2">
        {updateAvailable
          ? <Button type="button" size="sm" onClick={handleReload}>Reload</Button>
          : <Button type="button" size="sm" variant="outline" onClick={handleRetry}>Try again</Button>}
        {dismiss && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
      </div>
    </div>
  )
  return wrapStatus ? wrapStatus(status) : status
}

type RenderBoundaryProps = { children: ReactNode; control: LoadControl; silent?: boolean; placeholder?: ReactNode }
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
