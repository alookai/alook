"use client"

import { Component, type ReactNode } from "react"
import { useSelector } from "@tanstack/react-store"
import { Button } from "@/components/ui/button"
import { businessSchemaLifecycle, reloadForLatestDocument } from "./business-schema-lifecycle"
import { WEB_BUILD_ID } from "./web-build"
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
  view?: typeof ViewRecovery
  label?: string
}

export function LazyFeedback({ control, phase, retry, view: Recovery, label = "this view" }: FeedbackProps) {
  const { dismiss, wrapStatus } = control
  const availableBuildId = useSelector(businessSchemaLifecycle, state => state.availableBuildId)
  if (Recovery) return <Recovery chunk={phase === "failed"} retry={retry} />
  const updateAvailable = phase === "failed" && Boolean(availableBuildId && availableBuildId !== WEB_BUILD_ID)
  const message = phase === "render"
    ? "Couldn’t display this content."
    : updateAvailable
      ? "A newer version is available."
      : `Couldn't load ${label}.`
  const handleReload = () => {
    if (updateAvailable || !control.reload) void reloadForLatestDocument()
    else control.reload()
  }
  if (control.reload) {
    const entry = (
      <div role="alert" className="pointer-events-auto flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <p>{message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          {!updateAvailable && <Button type="button" variant="outline" onClick={retry}>Try again</Button>}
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
          : <Button type="button" size="sm" variant="outline" onClick={retry}>Try again</Button>}
        {dismiss && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
      </div>
    </div>
  )
  return wrapStatus ? wrapStatus(status) : status
}

export class LazyRenderBoundary extends Component<
  { children: ReactNode; control: LoadControl; silent?: boolean; placeholder?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    if (this.props.silent) return this.props.placeholder ?? null
    if (this.props.control.active === false) return null
    return <LazyFeedback control={this.props.control} phase="render" retry={() => this.setState({ failed: false })} />
  }
}
