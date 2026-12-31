"use client"

import { memo, useId } from "react"
import { LazyMotion, domAnimation, m } from "motion/react"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { cn } from "@/lib/utils"
import styles from "./feature-spotlight-scenes.module.css"

function MonochromeTrayMark({ className }: { readonly className?: string }) {
  const maskId = `sp-tray-mask-${useId().replaceAll(":", "")}`
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <defs>
        <mask id={maskId}>
          <rect width="24" height="24" fill="var(--sp-mask-show)" />
          <circle cx="9.2" cy="12.2" r="1.45" fill="var(--sp-mask-cut)" />
          <circle cx="14.6" cy="12.2" r="1.45" fill="var(--sp-mask-cut)" />
          <path
            d="M9.4 15.3C10.8 16.4 13.1 16.4 14.4 15.3"
            stroke="var(--sp-mask-cut)"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle cx="18.84" cy="5.16" r="3.76" fill="var(--sp-mask-cut)" />
        </mask>
      </defs>
      <path
        d="M3.2 15.6C3.3 10.1 6.4 6.1 11.9 6.1C17.2 6.1 20.2 10 20.2 15.6C20.2 19.1 17.3 20.8 11.9 20.8C6.4 20.8 3.1 19.1 3.2 15.6Z"
        fill="currentColor"
        mask={`url(#${maskId})`}
      />
      <circle cx="18.84" cy="5.16" r="2.51" fill="currentColor" />
    </svg>
  )
}

function TraySystemGlyphs() {
  const clipId = `sp-wifi-clip-${useId().replaceAll(":", "")}`
  return (
    <svg viewBox="0 0 36 14" fill="none" aria-hidden="true" className="h-3.5 w-9 opacity-60">
      <defs><clipPath id={clipId}><rect width="36" height="14" /></clipPath></defs>
      <g clipPath={`url(#${clipId})`}>
        <path d="M2.5 5.4C4.9 3.3 8.1 3.3 10.5 5.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M4.4 7.7C5.8 6.5 7.2 6.5 8.6 7.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <circle cx="6.5" cy="10.2" r="1.1" fill="currentColor" />
        <rect x="17" y="3.5" width="15" height="7" rx="2" stroke="currentColor" strokeWidth="1.2" />
        <rect x="19" y="5.5" width="9.5" height="3" rx="1" fill="currentColor" />
        <rect x="33" y="5.5" width="1.5" height="3" rx="0.75" fill="currentColor" />
      </g>
    </svg>
  )
}

export const DesktopSilentLaunchScene = memo(function DesktopSilentLaunchScene({
  reducedMotion,
}: {
  readonly reducedMotion: boolean
}) {
  return (
    <LazyMotion features={domAnimation}>
      <div
        data-slot="spotlight-scene"
        data-scene-id="desktop-silent-launch"
        data-reduced-motion={reducedMotion ? "true" : undefined}
        aria-hidden="true"
        className={styles.stage}
      >
        <div className={styles.stageGrid} />
        <div className={styles.desktopWindow}>
          <div className={styles.menuBar}>
            <div className={styles.menuBarLeft}>
              <span className={styles.menuDot} />
              <span className={styles.menuBarPill} />
              <span className={styles.menuBarPillShort} />
            </div>
            <div className={styles.trayCluster}>
              <div className={styles.trayIconSlot}>
                <MonochromeTrayMark className={styles.trayMark} />
                <span className={styles.trayUnreadRing} />
              </div>
              <TraySystemGlyphs />
            </div>
          </div>

          <div className={styles.desktopBody}>
            <m.div
              className={styles.wakeCardEntrance}
              initial={reducedMotion ? false : { opacity: 0, y: 22, scale: 0.94 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : { type: "spring", stiffness: 280, damping: 24, delay: 0.12 }
              }
            >
              <div className={styles.wakeCardFloat}>
                <div className={styles.wakeCard}>
                  <div className={styles.wakeHeader}>
                    <div className={styles.wakeBrandGroup}>
                      <AlookLogoMark className="size-4 shrink-0" />
                      <span className={styles.wakeTitleBar} />
                    </div>
                    <div className={styles.wakeStatusPill}>
                      <span className={styles.wakeStatusDot} />
                      <span className={styles.wakeStatusBar} />
                    </div>
                  </div>
                  <div className={styles.wakeRows}>
                    <div className={styles.wakeRow}>
                      <span className={cn(styles.wakeAvatar, styles.wakeAvatarA)} />
                      <div className={styles.wakeLines}>
                        <span className={cn(styles.wakeLinePrimary, "w-4/5")} />
                        <span className={cn(styles.wakeLineSecondary, "w-3/5")} />
                      </div>
                      <span className={styles.wakeUnreadPip} />
                    </div>
                    <div className={styles.wakeRow}>
                      <span className={cn(styles.wakeAvatar, styles.wakeAvatarB)} />
                      <div className={styles.wakeLines}>
                        <span className={cn(styles.wakeLinePrimary, "w-2/3")} />
                        <span className={cn(styles.wakeLineSecondary, "w-1/2")} />
                      </div>
                    </div>
                  </div>
                  <div className={styles.wakeComposer}>
                    <span className={styles.wakeComposerLine} />
                    <span className={styles.wakeComposerSend} />
                  </div>
                </div>
              </div>
            </m.div>
          </div>
        </div>
      </div>
    </LazyMotion>
  )
})
