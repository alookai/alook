"use client"

import { memo, useId } from "react"
import { LazyMotion, domAnimation, m } from "motion/react"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { cn } from "@/lib/utils"
import styles from "./feature-spotlight-scenes.module.css"

function UnreadCountBadgeSvg() {
  const gradId = `sp-unread-pill-${useId().replaceAll(":", "")}`
  return (
    <svg viewBox="0 0 26 16" fill="none" aria-hidden="true" className="h-4 w-7 shrink-0">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="26" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--inbox-unread)" />
          <stop offset="100%" stopColor="var(--inbox-unread)" stopOpacity="0.88" />
        </linearGradient>
      </defs>
      <rect width="26" height="16" rx="8" fill={`url(#${gradId})`} />
      <text
        x="13"
        y="11.5"
        textAnchor="middle"
        fill="var(--inbox-unread-foreground)"
        fontSize="9.5"
        fontWeight="700"
        fontFamily="var(--font-sans)"
      >
        3
      </text>
    </svg>
  )
}

export const MobileWidgetsScene = memo(function MobileWidgetsScene({
  reducedMotion,
}: {
  readonly reducedMotion: boolean
}) {
  return (
    <LazyMotion features={domAnimation}>
      <div
        data-slot="spotlight-scene"
        data-scene-id="mobile-widgets"
        data-reduced-motion={reducedMotion ? "true" : undefined}
        aria-hidden="true"
        className={styles.stage}
      >
        <div className={styles.stageGrid} />
        <div className={styles.phoneAnchor}>
          <div className={styles.phoneBezel}>
            <div className={styles.phoneScreen}>
              <m.div
                className={styles.islandCapsule}
                initial={reducedMotion ? false : { opacity: 0.45, scaleX: 0.54, scaleY: 0.84 }}
                animate={{ opacity: 1, scaleX: 1, scaleY: 1 }}
                transition={
                  reducedMotion
                    ? { duration: 0 }
                    : { type: "spring", stiffness: 330, damping: 24, delay: 0.06 }
                }
              >
                <div className={styles.islandLeft}>
                  <AlookLogoMark characterOnly className="size-4 shrink-0" />
                  <div className={styles.islandLines}>
                    <span className={styles.islandLineTop} />
                    <span className={styles.islandLineBottom} />
                  </div>
                </div>
                <div className={styles.waveGroup}>
                  <span className={cn(styles.waveBar, styles.waveBarOne)} />
                  <span className={cn(styles.waveBar, styles.waveBarTwo)} />
                  <span className={cn(styles.waveBar, styles.waveBarThree)} />
                  <span className={cn(styles.waveBar, styles.waveBarFour)} />
                </div>
              </m.div>

              <m.div
                className={styles.widgetCard}
                initial={reducedMotion ? false : { opacity: 0, y: -18, scale: 0.94 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={
                  reducedMotion
                    ? { duration: 0 }
                    : { type: "spring", stiffness: 300, damping: 23, delay: 0.22 }
                }
              >
                <div className={styles.widgetHeader}>
                  <div className={styles.widgetTitleGroup}>
                    <AlookLogoMark className="size-4 shrink-0" />
                    <span className={styles.widgetTitleBar} />
                  </div>
                  <UnreadCountBadgeSvg />
                </div>
                <div className={styles.widgetRows}>
                  <div className={styles.widgetRow}>
                    <span className={cn(styles.widgetAvatar, styles.wakeAvatarA)} />
                    <div className={styles.widgetLines}>
                      <span className={cn(styles.widgetLineTop, "w-4/5")} />
                      <span className={cn(styles.widgetLineSub, "w-3/5")} />
                    </div>
                  </div>
                  <div className={styles.widgetRow}>
                    <span className={cn(styles.widgetAvatar, styles.wakeAvatarB)} />
                    <div className={styles.widgetLines}>
                      <span className={cn(styles.widgetLineTop, "w-3/4")} />
                      <span className={cn(styles.widgetLineSub, "w-1/2")} />
                    </div>
                  </div>
                </div>
              </m.div>

              <div className={styles.appGridRow}>
                <span className={styles.appTile} />
                <span className={styles.appTile} />
                <span className={styles.appTile} />
                <span className={styles.appTile} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </LazyMotion>
  )
})
