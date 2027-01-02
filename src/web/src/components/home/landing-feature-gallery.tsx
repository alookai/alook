"use client"

import * as m from "#paraglide/messages"
import { ZoneLink } from "@/components/layout/public-layout"
import { buttonVariants } from "@/components/ui/button"
import { HandAccent } from "@/components/brand/hand-accent"
import { StepSlide } from "@/components/ui/step-slide"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { DocumentNavigationLink } from "./document-navigation-link"

import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { trackLandingCtaClicked } from "@/lib/analytics"
import { publicTid } from "@/lib/public-testids"
import { sceneDurationMs, type LandingScene } from "./landing-shell-motion-timeline"
import styles from "./landing-feature-gallery.module.css"
import mediaStyles from "./deferred-landing-media.module.css"

class FeatureSceneFallback extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

const FeatureScene = lazy(() => import("./landing-feature-scene"))
const features: {
  id: string
  tab: string
  title: string
  accent: string
  description: string
  cta: string
  secondaryLink?: { href: string; label: string }
  scene: LandingScene
}[] = [
  {
    id: "product",
    description: m.home_feature_product_desc(),
    title: m.home_feature_product_title(),
    accent: m.home_feature_product_accent(),
    cta: m.home_feature_product_cta(),
    tab: m.home_feature_product_tab(),
    scene: "server",
  },
  {
    id: "ownership",
    description: m.home_feature_ownership_desc(),
    title: m.home_feature_ownership_title(),
    accent: m.home_feature_ownership_accent(),
    cta: m.home_action_connect_agent(),
    secondaryLink: { href: "/agents", label: m.home_feature_ownership_all_agents() },
    tab: m.home_feature_ownership_tab(),
    scene: "machine",
  },
  {
    id: "reach",
    description: m.home_feature_reach_desc(),
    title: m.home_feature_reach_title(),
    accent: m.home_feature_reach_accent(),
    cta: m.home_feature_reach_cta(),
    tab: m.home_feature_reach_tab(),
    scene: "server",
  },
  {
    id: "identity",
    description: m.home_feature_identity_desc(),
    title: m.home_feature_identity_title(),
    accent: m.home_feature_identity_accent(),
    cta: m.home_feature_identity_cta(),
    tab: m.home_feature_identity_tab(),
    scene: "identity",
  },
  {
    id: "continuity",
    description: m.home_feature_continuity_desc(),
    title: m.home_feature_continuity_title(),
    accent: m.home_feature_continuity_accent(),
    cta: m.home_feature_continuity_cta(),
    tab: m.home_feature_continuity_tab(),
    scene: "continuity",
  },
  {
    id: "automation",
    description: m.home_feature_automation_desc(),
    title: m.home_feature_automation_title(),
    accent: m.home_feature_automation_accent(),
    cta: m.home_feature_automation_cta(),
    tab: m.home_feature_automation_tab(),
    scene: "automation",
  },
  {
    id: "schedules",
    description: m.home_feature_schedules_desc(),
    title: m.home_feature_schedules_title(),
    accent: m.home_feature_schedules_accent(),
    cta: m.home_feature_schedules_cta(),
    tab: m.home_feature_schedules_tab(),
    scene: "schedules",
  },
  {
    id: "chat-apps",
    description: m.home_feature_chat_apps_desc(),
    title: m.home_feature_chat_apps_title(),
    accent: m.home_feature_chat_apps_accent(),
    cta: m.home_feature_chat_apps_cta(),
    tab: m.home_feature_chat_apps_tab(),
    scene: "chat-apps",
  },
]

export function LandingFeatureGallery({ isLoggedIn }: { isLoggedIn: boolean }) {
  const [selected, setSelected] = useState(0)
  const [nearViewport, setNearViewport] = useState<boolean>(() => typeof window !== "undefined" && !("IntersectionObserver" in window))
  const [visible, setVisible] = useState<boolean>(() => typeof window !== "undefined" && !("IntersectionObserver" in window))
  const [loadedFeature, setLoadedFeature] = useState<string | null>(null)
  const [paused, setPaused] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [reduced, setReduced] = useState(true)
  const [documentVisible, setDocumentVisible] = useState(true)
  const [mediaReady, setMediaReady] = useState(false)
  const gallerySection = useRef<HTMLElement>(null)
  const section = useRef<HTMLDivElement>(null)
  const tabList = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ left: false, right: false })
  const drag = useRef<{ id: number; x: number; scroll: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  const keyboardMove = useRef(false)
  const hasSelectedChanged = useRef(false)
  const current = features[selected]

  useEffect(() => {
    if (!hasSelectedChanged.current) {
      hasSelectedChanged.current = true
      return
    }
    const tab = tabs.current[selected]
    const list = tabList.current
    if (!tab || !list) return
    const item = tab.getBoundingClientRect()
    const row = list.getBoundingClientRect()
    if (item.left < row.left + 24) list.scrollLeft += item.left - row.left - 24
    else if (item.right > row.right - 24) list.scrollLeft += item.right - row.right + 24
  }, [selected])

  useEffect(() => {
    if (!nearViewport) return
    const list = tabList.current
    if (!list) return
    const sync = () => setEdges({ left: list.scrollLeft > 1, right: list.scrollLeft + list.clientWidth < list.scrollWidth - 1 })
    list.addEventListener("scroll", sync, { passive: true })
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || list.scrollWidth <= list.clientWidth) return
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1)
      const next = Math.max(0, Math.min(list.scrollWidth - list.clientWidth, list.scrollLeft + delta))
      if (next === list.scrollLeft) return
      event.preventDefault()
      list.scrollLeft = next
    }
    list.addEventListener("wheel", wheel, { passive: false })
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(sync)
      observer.observe(list)
      return () => { list.removeEventListener("scroll", sync); list.removeEventListener("wheel", wheel); observer.disconnect() }
    }
    sync()
    return () => { list.removeEventListener("scroll", sync); list.removeEventListener("wheel", wheel) }
  }, [nearViewport])

  useEffect(() => {
    if (!("IntersectionObserver" in window)) return
    const cleanups: Array<() => void> = []
    if (gallerySection.current) {
      const nearObserver = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setNearViewport(true)
          nearObserver.disconnect()
        }
      }, { rootMargin: "300px 0px" })
      nearObserver.observe(gallerySection.current)
      cleanups.push(() => nearObserver.disconnect())
    }
    if (section.current) {
      const observer = new IntersectionObserver(entries => {
        const entry = entries[entries.length - 1]
        setVisible(Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.3))
      }, { threshold: 0.3 })
      observer.observe(section.current)
      cleanups.push(() => observer.disconnect())
    }
    return () => { cleanups.forEach(fn => fn()) }
  }, [])

  if (visible && loadedFeature !== current.id) {
    setLoadedFeature(current.id)
  }

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    const syncMotion = () => setReduced(query.matches)
    const syncVisibility = () => setDocumentVisible(document.visibilityState !== "hidden")
    syncMotion()
    syncVisibility()
    query.addEventListener("change", syncMotion)
    document.addEventListener("visibilitychange", syncVisibility)
    return () => {
      query.removeEventListener("change", syncMotion)
      document.removeEventListener("visibilitychange", syncVisibility)
    }
  }, [])

  useEffect(() => {
    if (!visible || !documentVisible || reduced || paused || hovered || focused || !mediaReady) return
    const timer = window.setTimeout(() => {
      setMediaReady(false)
      setSelected(index => (index + 1) % features.length)
    }, Math.max(15000, sceneDurationMs(current.scene) + 1500))
    return () => window.clearTimeout(timer)
  }, [visible, documentVisible, reduced, paused, hovered, focused, mediaReady, current.scene])

  function select(index: number) {
    setNearViewport(true)
    setPaused(true)
    if (index !== selected) setMediaReady(false)
    setSelected(index)
  }

  return (
    <section
      ref={gallerySection}
      id="product"
      className={`${styles.section} ${current.id === "ownership" ? styles.dark : ""}`}
      aria-label={m.home_features_section_aria()}
    onMouseEnter={() => { setNearViewport(true); setHovered(true) }} onMouseLeave={() => setHovered(false)}
    onFocusCapture={() => { setNearViewport(true); setFocused(true) }} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
    <div className={styles.container} data-testid={publicTid.landingMainContainer}>
      <div className={styles.intro}>
        <p className={styles.eyebrow}>{m.home_features_tabs_aria()}</p>
        <h2 id="features-heading" className={styles.sectionHeading}>
          {m.home_features_heading_prefix()}
          <HandAccent>{m.home_features_heading_accent()}</HandAccent>
        </h2>
      </div>
      <div className={styles.controls} data-left={edges.left} data-right={edges.right}>
        {/* The shared Tabs component (Gus #2354); the panel below is the step slide. */}
        <Tabs value={current.id} onValueChange={value => { const index = features.findIndex(feature => feature.id === value); if (index >= 0) select(index) }}>
        <div ref={tabList} className={`${styles.tabs} scrollbar-none`}
          data-overflow={edges.left || edges.right}
          onPointerDown={event => {
            setNearViewport(true)
            keyboardMove.current = false
            suppressClick.current = false
            if (event.pointerType !== "mouse" || event.button !== 0 || event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) { drag.current = null; return }
            drag.current = { id: event.pointerId, x: event.clientX, scroll: event.currentTarget.scrollLeft, moved: false }
          }}
          onPointerMove={event => {
            const start = drag.current
            if (event.pointerType !== "mouse" || !start || start.id !== event.pointerId || !event.buttons) return
            const distance = event.clientX - start.x
            if (!start.moved && Math.abs(distance) < 6) return
            if (!start.moved) {
              start.moved = true
              event.currentTarget.setPointerCapture?.(event.pointerId)
            }
            event.currentTarget.scrollLeft = start.scroll - distance
          }}
          onPointerUp={event => {
            const active = drag.current
            if (!active || active.id !== event.pointerId) return
            if (active.moved) suppressClick.current = true
            drag.current = null
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture?.(event.pointerId)
          }}
          onPointerCancel={event => {
            if (drag.current?.id === event.pointerId) drag.current = null
          }}
          onLostPointerCapture={event => {
            if (event.target !== event.currentTarget || drag.current?.id !== event.pointerId) return
            drag.current = null
          }}
          onClickCapture={event => {
            if (event.detail > 0 && suppressClick.current) {
              event.preventDefault()
              event.stopPropagation()
              suppressClick.current = false
            }
          }}>
          <TabsList
            deferIndicator={!nearViewport}
            className="w-max max-w-none flex-nowrap"
            aria-label={m.home_features_tabs_aria()}
            // Arrow keys, Home and End select the tab they move focus to (DESIGN.md). Not
            // activateOnFocus: a mouse press that starts a tray drag must not change the tab.
            onKeyDown={event => { keyboardMove.current = ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) }}>
            {features.map((feature, index) => <TabsTrigger key={feature.id} value={feature.id} ref={element => { tabs.current[index] = element }}
              id={`feature-tab-${feature.id}`} aria-controls="feature-panel"
              onFocus={() => { if (keyboardMove.current) { keyboardMove.current = false; select(index) } }}>{feature.tab}</TabsTrigger>)}
          </TabsList>
        </div>
        </Tabs>
      </div>
      <StepSlide
        testId={publicTid.landingFeatureTransition}
        step={current.id}
        order={selected}
        className={styles.slide}
      >
      <div id="feature-panel" role="tabpanel" aria-labelledby={`feature-tab-${current.id}`} className={styles.panel}>
        <div className={styles.copy}>
          <h3>
            {current.title.slice(0, current.title.lastIndexOf(current.accent))}
            <HandAccent>{current.accent}</HandAccent>
            {current.title.slice(current.title.lastIndexOf(current.accent) + current.accent.length)}
          </h3>
          <p>{current.description}</p>
          <div className={styles.copyActions}>
            <DocumentNavigationLink href={isLoggedIn ? "/c/me" : "/sign-in"} data-variant="default" className={buttonVariants({ size: "lg" })}
              data-testid={publicTid.landingSectionCta(current.id)}
              onClick={event => trackLandingCtaClicked({ cta_name: `${current.id}_${isLoggedIn ? "open_app" : "get_started"}` }, event)}>{current.cta}</DocumentNavigationLink>
            {current.secondaryLink ? (
              <ZoneLink
                zone="main"
                href={current.secondaryLink.href}
                className={styles.secondaryLink}
                data-testid={`landing-feature-link-${current.id}`}
              >
                {current.secondaryLink.label}
                <span aria-hidden="true">→</span>
              </ZoneLink>
            ) : null}
          </div>
        </div>
        <div ref={section} className={styles.stage}>
          {loadedFeature === current.id ? <FeatureSceneFallback key={current.id} fallback={<FeaturePoster scene={current.scene} />}>
            <Suspense fallback={<FeaturePoster scene={current.scene} />}>
              <SceneReady key={current.id} onReady={setMediaReady}><FeatureScene feature={current.id} /></SceneReady>
            </Suspense>
          </FeatureSceneFallback> : <FeaturePoster scene={current.scene} />}
        </div>
      </div>
      </StepSlide>
    </div>
  </section>
  )
}

function SceneReady({ onReady, children }: { onReady: (ready: boolean) => void; children: ReactNode }) {
  useEffect(() => { onReady(true); return () => onReady(false) }, [onReady])
  return children
}

const FEATURE_POSTER_ALT: Record<LandingScene, string> = {
  server: m.home_poster_alt_server(),
  machine: m.home_poster_alt_machine(),
  identity: m.home_poster_alt_identity(),
  continuity: m.home_poster_alt_continuity(),
  provider: m.home_poster_alt_provider(),
  spaces: m.home_poster_alt_spaces(),
  automation: m.home_poster_alt_automation(),
  schedules: m.home_poster_alt_schedules(),
  "chat-apps": m.home_poster_alt_chat_apps(),
}

function FeaturePoster({ scene }: { scene: LandingScene }) {
  return <div className={styles.poster}>{[false, true].map(dark => <img key={String(dark)} className={dark ? mediaStyles.darkPoster : mediaStyles.lightPoster} src={`/landing/posters/${scene}${dark ? "-dark" : ""}.webp`} width={1120} height={660} loading="lazy" alt={FEATURE_POSTER_ALT[scene]} />)}</div>
}
