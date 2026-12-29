"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import * as m from "#paraglide/messages"
import { HandAccent } from "@/components/brand/hand-accent"
import { useViewportGate } from "@/hooks/use-viewport-gate"
import { LandingWorkspaceSkeleton } from "./landing-workspace-skeleton"
import styles from "./landing-interactive-shell.module.css"

const WORKSPACE_HASHES = new Set(["#workspace", "#workspace-heading"])

export function LandingInteractiveDemo({
  heroReady,
  heading,
}: {
  heroReady: boolean
  heading?: ReactNode
}) {
  const [ready, setReady] = useState(false)
  const sectionRef = useRef<HTMLElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const nearViewport = useViewportGate(sectionRef, WORKSPACE_HASHES)
  const shouldMountFrame = heroReady && nearViewport

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin === window.location.origin && event.source === frame.current?.contentWindow && event.data?.type === "alook-demo-ready") setReady(true)
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [])
  return (
    <section
      ref={sectionRef}
      id="workspace"
      tabIndex={-1}
      className={styles.section}
      aria-label={m.home_demo_section_aria()}
      data-testid="landing-interactive-section"
    >
      <h2 id="workspace-heading" tabIndex={-1} className={styles.demoHeading} data-landing-scroll-anchor>
        {heading ?? (
          <>
            {m.home_demo_heading_prefix()}
            <HandAccent>{m.home_demo_heading_accent()}</HandAccent>
            {m.home_demo_heading_suffix()}
          </>
        )}
      </h2>
      <div className={styles.frame} aria-busy={!ready}>
        {!ready && <LandingWorkspaceSkeleton />}
        {shouldMountFrame && (
          <iframe
            ref={frame}
            src="/demo"
            title={m.home_demo_workspace_title()}
            className={styles.workspace}
            aria-hidden={!ready}
            tabIndex={ready ? undefined : -1}
            style={{ opacity: ready ? 1 : 0 }}
          />
        )}
      </div>
    </section>
  )
}
