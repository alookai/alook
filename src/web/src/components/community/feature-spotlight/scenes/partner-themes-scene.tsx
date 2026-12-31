"use client"

import { memo, useId } from "react"
import { LazyMotion, domAnimation, m } from "motion/react"
import { cn } from "@/lib/utils"
import styles from "./feature-spotlight-scenes.module.css"

function MiniWorkspaceSvg({
  variant,
  className,
}: {
  readonly variant: "nerdconf" | "berlin" | "festive"
  readonly className: string
}) {
  const uid = useId().replaceAll(":", "")
  const beamId = `sp-beam-${variant}-${uid}`
  const clipId = `sp-clip-${variant}-${uid}`
  const p = variant === "nerdconf" ? "p1" : variant === "berlin" ? "p2" : "p3"

  const canvas = `var(--sp-${p}-canvas)`
  const rail = `var(--sp-${p}-rail)`
  const sidebar = `var(--sp-${p}-sidebar)`
  const surface = `var(--sp-${p}-surface)`
  const ink = `var(--sp-${p}-ink)`
  const muted = `var(--sp-${p}-muted)`
  const accent = `var(--sp-${p}-accent)`
  const beam = `var(--sp-${p}-beam)`

  return (
    <svg viewBox="0 0 296 152" fill="none" aria-hidden="true" className={cn(styles.workspaceLayer, className)}>
      <defs>
        <clipPath id={clipId}><rect width="296" height="152" rx="13" /></clipPath>
        {variant === "nerdconf" ? (
          <linearGradient id={beamId} x1="172" y1="-10" x2="296" y2="128" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={beam} stopOpacity="0.46" />
            <stop offset="52%" stopColor={accent} stopOpacity="0.16" />
            <stop offset="100%" stopColor={accent} stopOpacity="0" />
          </linearGradient>
        ) : variant === "berlin" ? (
          <linearGradient id={beamId} x1="140" y1="0" x2="296" y2="96" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--sp-p2-stop-1)" stopOpacity="0.34" />
            <stop offset="50%" stopColor="var(--sp-p2-stop-2)" stopOpacity="0.24" />
            <stop offset="100%" stopColor="var(--sp-p2-stop-3)" stopOpacity="0.22" />
          </linearGradient>
        ) : (
          <radialGradient id={beamId} cx="0.68" cy="0.14" r="0.65">
            <stop offset="0%" stopColor="var(--sp-p3-bulb-gold)" stopOpacity="0.36" />
            <stop offset="55%" stopColor="var(--sp-p3-bulb-vermilion)" stopOpacity="0.12" />
            <stop offset="100%" stopColor="var(--sp-p3-bulb-gold)" stopOpacity="0" />
          </radialGradient>
        )}
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect width="296" height="152" fill={canvas} />
        <rect x="0" y="0" width="32" height="152" fill={rail} />
        <rect x="0" y="21" width="3" height="14" rx="1.5" fill={accent} />
        <rect x="8" y="20" width="16" height="16" rx="5" fill={accent} />
        <rect x="8" y="44" width="16" height="16" rx="5" fill={muted} />
        <rect x="8" y="68" width="16" height="16" rx="5" fill={muted} />
        <circle cx="16" cy="134" r="6" fill={muted} />

        <rect x="32" y="0" width="76" height="152" fill={sidebar} />
        <rect x="42" y="14" width="44" height="6" rx="3" fill={ink} fillOpacity="0.72" />
        <rect x="40" y="32" width="60" height="16" rx="5" fill={accent} fillOpacity="0.18" />
        <rect x="46" y="38" width="36" height="4" rx="2" fill={accent} />
        <rect x="46" y="56" width="42" height="4" rx="2" fill={muted} />
        <rect x="46" y="70" width="34" height="4" rx="2" fill={muted} />
        <rect x="46" y="84" width="46" height="4" rx="2" fill={muted} />
        <rect x="40" y="124" width="60" height="18" rx="6" fill={surface} fillOpacity="0.88" />
        <circle cx="50" cy="133" r="4.5" fill={accent} />
        <rect x="59" y="131" width="28" height="4" rx="2" fill={muted} />

        {variant === "nerdconf" ? (
          <g>
            <polygon points="184,0 296,0 296,124 148,0" fill={`url(#${beamId})`} />
            <line x1="176" y1="0" x2="296" y2="108" stroke={beam} strokeOpacity="0.55" strokeWidth="1.25" />
            <line x1="204" y1="0" x2="296" y2="82" stroke={beam} strokeOpacity="0.28" strokeWidth="1" />
          </g>
        ) : variant === "berlin" ? (
          <g>
            <polygon points="154,0 296,0 296,92 224,92" fill={`url(#${beamId})`} />
            <path d="M214 0L296 82" stroke={accent} strokeOpacity="0.48" strokeWidth="1.5" />
            <circle cx="272" cy="24" r="9" stroke={beam} strokeOpacity="0.42" strokeWidth="1.5" />
          </g>
        ) : (
          <g>
            <rect x="108" y="0" width="188" height="152" fill={`url(#${beamId})`} />
            <path d="M112 20Q160 32 206 20T292 22" stroke={ink} strokeOpacity="0.24" strokeWidth="1" fill="none" />
            <circle cx="134" cy="25" r="3.5" fill="var(--sp-p3-bulb-gold)" />
            <circle cx="164" cy="27" r="3.5" fill="var(--sp-p3-bulb-vermilion)" />
            <circle cx="196" cy="22" r="3.5" fill="var(--sp-p3-bulb-pine)" />
            <circle cx="228" cy="25" r="3.5" fill="var(--sp-p3-bulb-gold)" />
            <circle cx="260" cy="26" r="3.5" fill="var(--sp-p3-bulb-vermilion)" />
          </g>
        )}

        <rect x="122" y="14" width="52" height="6" rx="3" fill={ink} fillOpacity="0.78" />
        <rect x="108" y="29" width="188" height="1" fill={muted} fillOpacity="0.6" />
        <circle cx="130" cy="51" r="8" fill={accent} fillOpacity="0.88" />
        <rect x="145" y="45" width="44" height="5" rx="2.5" fill={ink} fillOpacity="0.72" />
        <rect x="145" y="54" width="114" height="4.5" rx="2.25" fill={muted} />
        <rect x="145" y="63" width="84" height="4.5" rx="2.25" fill={muted} />

        <circle cx="130" cy="87" r="8" fill={surface} stroke={accent} strokeWidth="1.5" />
        <rect x="145" y="81" width="38" height="5" rx="2.5" fill={ink} fillOpacity="0.65" />
        <rect x="145" y="90" width="98" height="14" rx="5" fill={surface} stroke={muted} strokeWidth="1" />
        <rect x="153" y="95" width="54" height="4" rx="2" fill={accent} fillOpacity="0.85" />

        <rect x="120" y="122" width="164" height="20" rx="10" fill={surface} stroke={muted} strokeWidth="1" />
        <rect x="132" y="130" width="66" height="4" rx="2" fill={muted} />
        <circle cx="272" cy="132" r="6" fill={accent} />
      </g>
    </svg>
  )
}

function SwatchOrbSvg({ primary, secondary }: { readonly primary: string; readonly secondary: string }) {
  const clipId = `sp-orb-${useId().replaceAll(":", "")}`
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-full">
      <defs><clipPath id={clipId}><circle cx="12" cy="12" r="12" /></clipPath></defs>
      <g clipPath={`url(#${clipId})`}>
        <rect width="24" height="24" fill={primary} />
        <polygon points="24,0 24,24 0,24" fill={secondary} />
      </g>
    </svg>
  )
}

export const PartnerThemesScene = memo(function PartnerThemesScene({
  reducedMotion,
}: {
  readonly reducedMotion: boolean
}) {
  return (
    <LazyMotion features={domAnimation}>
      <div
        data-slot="spotlight-scene"
        data-scene-id="partner-themes"
        data-reduced-motion={reducedMotion ? "true" : undefined}
        aria-hidden="true"
        className={styles.stage}
      >
        <div className={styles.stageGrid} />
        <div className={cn(styles.auraLayer, styles.auraLayerOne)} />
        <div className={cn(styles.auraLayer, styles.auraLayerTwo)} />
        <div className={cn(styles.auraLayer, styles.auraLayerThree)} />
        <div className={styles.partnerScale}>
          <m.div
            className={styles.partnerStack}
            initial={reducedMotion ? false : { opacity: 0, y: 12, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 290, damping: 26 }}
          >
            <div className={styles.workspaceShell}>
              <MiniWorkspaceSvg variant="nerdconf" className={styles.workspaceLayerOne} />
              <MiniWorkspaceSvg variant="berlin" className={styles.workspaceLayerTwo} />
              <MiniWorkspaceSvg variant="festive" className={styles.workspaceLayerThree} />
            </div>
            <div className={styles.swatchDock}>
              <div className={styles.swatchSlot}>
                <span className={cn(styles.swatchHalo, styles.swatchHaloOne)} />
                <div className={cn(styles.swatchOrb, styles.swatchOrbOne)}>
                  <SwatchOrbSvg primary="var(--sp-p1-canvas)" secondary="var(--sp-p1-accent)" />
                </div>
              </div>
              <div className={styles.swatchSlot}>
                <span className={cn(styles.swatchHalo, styles.swatchHaloTwo)} />
                <div className={cn(styles.swatchOrb, styles.swatchOrbTwo)}>
                  <SwatchOrbSvg primary="var(--sp-p2-canvas)" secondary="var(--sp-p2-accent)" />
                </div>
              </div>
              <div className={styles.swatchSlot}>
                <span className={cn(styles.swatchHalo, styles.swatchHaloThree)} />
                <div className={cn(styles.swatchOrb, styles.swatchOrbThree)}>
                  <SwatchOrbSvg primary="var(--sp-p3-canvas)" secondary="var(--sp-p3-accent)" />
                </div>
              </div>
            </div>
          </m.div>
        </div>
      </div>
    </LazyMotion>
  )
})
