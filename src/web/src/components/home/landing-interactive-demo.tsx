"use client"

import { useEffect, useRef, useState } from "react"
import { HandAccent } from "@/components/brand/hand-accent"
import { LandingWorkspaceSkeleton } from "./landing-workspace-skeleton"
import styles from "./landing-interactive-shell.module.css"

export function LandingInteractiveDemo({ heroReady }: { heroReady: boolean }) {
  const [ready, setReady] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin === window.location.origin && event.source === frame.current?.contentWindow && event.data?.type === "alook-demo-ready") setReady(true)
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [])
  return <section id="workspace" tabIndex={-1} className={styles.section} aria-label="Explore AmeyaTeams" data-testid="landing-interactive-section">
    <h2 id="workspace-heading" tabIndex={-1} className={styles.demoHeading} data-landing-scroll-anchor>Imagine your <HandAccent>team and friends</HandAccent> here</h2>
    <div className={styles.frame} aria-busy={!ready}>
      {!ready && <LandingWorkspaceSkeleton />}
      {heroReady && <iframe ref={frame} src="/demo" title="AmeyaTeams workspace" className={styles.workspace} aria-hidden={!ready} tabIndex={ready ? undefined : -1} style={{ opacity: ready ? 1 : 0 }} />}
    </div>
  </section>
}
