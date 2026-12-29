"use client"

import { useRef } from "react"
import * as m from "#paraglide/messages"
import { useDemoIframeReady } from "@/hooks/home/use-demo-iframe-ready"
import { useViewportGate } from "@/hooks/use-viewport-gate"
import { LandingWorkspaceSkeleton } from "./landing-workspace-skeleton"
import styles from "./embedded-mock-shell.module.css"

export function EmbeddedMockShell({
  title = m.home_demo_embedded_title(),
  caption,
  className,
}: {
  title?: string
  caption?: string
  className?: string
}) {
  const containerRef = useRef<HTMLElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const shouldMount = useViewportGate(containerRef)
  const ready = useDemoIframeReady(frameRef)

  return (
    <figure
      ref={containerRef}
      className={className ? `${styles.figure} ${className}` : styles.figure}
      data-testid="embedded-mock-shell"
    >
      <div className={styles.frame} aria-busy={!ready}>
        {!ready && <LandingWorkspaceSkeleton />}
        {shouldMount && (
          <iframe
            ref={frameRef}
            src="/demo"
            title={title}
            className={styles.iframe}
            aria-hidden={!ready}
            tabIndex={ready ? undefined : -1}
            style={{ opacity: ready ? 1 : 0 }}
          />
        )}
      </div>
      {caption ? <figcaption className={styles.caption}>{caption}</figcaption> : null}
    </figure>
  )
}
