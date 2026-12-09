"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { HandAccent } from "@/components/brand/hand-accent"
import { useViewportGate } from "@/hooks/use-viewport-gate"
import { LandingWorkspaceSkeleton } from "./landing-workspace-skeleton"
import styles from "./landing-interactive-shell.module.css"

const WORKSPACE_HASHES = new Set(["#workspace", "#workspace-heading"])

const TEAM_START_STEPS = [
  {
    step: "01",
    title: "One person connects an AI",
    detail: "Pair a computer running Claude Code, Codex, Cursor, or 6+ local tools. Files stay local.",
  },
  {
    step: "02",
    title: "Share a room link",
    detail: "Teammates and external clients join free in any browser or phone — zero CLI setup.",
  },
  {
    step: "03",
    title: "@mention AI together",
    detail: "Ask questions, inspect drafts, and gate sensitive actions with one-tap approval cards in one thread.",
  },
] as const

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
  return <section ref={sectionRef} id="workspace" tabIndex={-1} className={styles.section} aria-label="Explore Alook" data-testid="landing-interactive-section">
    <h2 id="workspace-heading" tabIndex={-1} className={styles.demoHeading} data-landing-scroll-anchor>
      {heading ?? <>Imagine your <HandAccent>team and friends</HandAccent> here</>}
    </h2>
    <ol className={styles.stepsStrip} aria-label="How your team gets started">
      {TEAM_START_STEPS.map((item) => (
        <li key={item.step} className={styles.stepCard}>
          <span className={styles.stepNum} aria-hidden="true">{item.step}</span>
          <div className={styles.stepCopy}>
            <p className={styles.stepTitle}>{item.title}</p>
            <p className={styles.stepDetail}>{item.detail}</p>
          </div>
        </li>
      ))}
    </ol>
    <div className={styles.frame} aria-busy={!ready}>
      {!ready && <LandingWorkspaceSkeleton />}
      {shouldMountFrame && <iframe ref={frame} src="/demo" title="Alook workspace" className={styles.workspace} aria-hidden={!ready} tabIndex={ready ? undefined : -1} style={{ opacity: ready ? 1 : 0 }} />}
    </div>
  </section>
}
