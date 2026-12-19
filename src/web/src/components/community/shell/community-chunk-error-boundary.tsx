"use client"

import { Component, type ErrorInfo, type ReactNode } from "react"
import { ViewRecovery } from "@/lib/view-recovery"
import {
  discoverDocumentUpdate,
  isChunkLoadError,
} from "@/lib/business-schema-lifecycle"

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

  constructor(props: CommunityChunkErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, prevResetKey: props.resetKey }
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.props.onError?.(error, errorInfo)
    if (isChunkLoadError(error)) {
      void discoverDocumentUpdate({ reloadIfClean: true })
    }
  }

  private handleRetry = () => {
    this.props.onRetry?.()
    this.setState({ hasError: false })
  }

  override render() {
    if (!this.state.hasError) return this.props.children
    return <ViewRecovery compact={this.props.compact} chunk={this.state.chunk} retry={this.handleRetry} />
  }
}
