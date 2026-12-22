"use client"

import { Component, type ErrorInfo, type ReactNode } from "react"
import { ViewRecovery } from "@/lib/view-recovery"
import {
  discoverDocumentUpdate,
  isChunkLoadError,
} from "@/lib/business-schema-lifecycle"
import { reportClientError } from "@/lib/client-errors"

type CommunityChunkErrorBoundaryProps = {
  resetKey: string
  onRetry?: () => void
  onError?: (error: Error, errorInfo: ErrorInfo) => void
  compact?: boolean
  children: ReactNode
}

type CommunityChunkErrorBoundaryState = {
  hasError: boolean
  chunk?: boolean
  prevResetKey: string
}

export class CommunityChunkErrorBoundary extends Component<
  CommunityChunkErrorBoundaryProps,
  CommunityChunkErrorBoundaryState
> {
  static getDerivedStateFromError(error: unknown): Partial<CommunityChunkErrorBoundaryState> {
    return { hasError: true, chunk: isChunkLoadError(error) }
  }

  static getDerivedStateFromProps(
    props: CommunityChunkErrorBoundaryProps,
    state: CommunityChunkErrorBoundaryState,
  ): Partial<CommunityChunkErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { hasError: false, prevResetKey: props.resetKey }
    }
    return null
  }

  private lastError: Error | null = null

  constructor(props: CommunityChunkErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, prevResetKey: props.resetKey }
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.lastError = error
    this.props.onError?.(error, errorInfo)
    reportClientError(error, {
      kind: isChunkLoadError(error) ? "chunk_load" : "react_boundary",
      boundary: "community_chunk_boundary",
      componentStack: errorInfo.componentStack,
    })
    if (isChunkLoadError(error)) {
      void discoverDocumentUpdate({ reloadIfClean: true, force: true })
    }
  }

  private handleRetry = () => {
    const err = this.lastError
    reportClientError(err ?? "Community chunk boundary retry", {
      kind: "ui_retry",
      boundary: "community_chunk_boundary",
      code: "try_again",
      noStack: !err,
      force: true,
    })
    this.lastError = null
    this.props.onRetry?.()
    this.setState({ hasError: false })
  }

  override render() {
    if (!this.state.hasError) return this.props.children
    return <ViewRecovery compact={this.props.compact} chunk={this.state.chunk} retry={this.handleRetry} />
  }
}
