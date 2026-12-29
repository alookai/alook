"use client"

import { useRef, type CSSProperties, type ReactNode, type RefObject } from "react"
import * as m from "#paraglide/messages"
import { useTheme } from "next-themes"
import { useElementScale } from "@/hooks/use-element-scale"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import mediaStyles from "./deferred-landing-media.module.css"
import styles from "./landing-reach-motion.module.css"

const PHONE_BUTTON_CLASSES = [
  styles.phoneMuteButton,
  styles.phoneVolumeUpButton,
  styles.phoneVolumeDownButton,
  styles.phonePowerButton,
] as const

type LandingPosterProps = {
  poster: string
  darkPoster: string
  width: number
  height: number
  priority?: boolean
  eager?: boolean
  alt?: string
}

export function LandingPoster({ poster, darkPoster, width, height, priority = false, eager = false, alt = "" }: LandingPosterProps) {
  const { theme } = useTheme()
  const hydrated = useHydratedClient()
  const explicitTheme = hydrated && (theme === "light" || theme === "dark") ? theme : null
  const shared = { width, height, decoding: "async" as const }
  const eagerImg = (src: string) => (
    <img {...shared} src={src} alt={alt} className="block h-auto w-full" fetchPriority={priority ? "high" : undefined} />
  )

  return (
    <div style={{ width: "100%", aspectRatio: `${width} / ${height}` }}>
      {priority || eager ? (
        explicitTheme ? (
          eagerImg(explicitTheme === "dark" ? darkPoster : poster)
        ) : (
          <picture className="block w-full">
            <source media="(prefers-color-scheme: dark)" srcSet={darkPoster} />
            {eagerImg(poster)}
          </picture>
        )
      ) : (
        [
          { src: poster, className: mediaStyles.lightPoster },
          { src: darkPoster, className: mediaStyles.darkPoster },
        ].map(({ src, className }) => <img key={src} {...shared} src={src} alt={alt} className={className} loading="lazy" />)
      )}
    </div>
  )
}

export function LandingReachFrame({
  laptop,
  phone,
  stageRef,
  beat,
}: {
  laptop: ReactNode
  phone: ReactNode
  stageRef?: RefObject<HTMLDivElement | null>
  beat?: number
}) {
  const internalRef = useRef<HTMLDivElement>(null)
  const resolvedRef = stageRef ?? internalRef
  const scale = useElementScale(resolvedRef, 1120)

  return (
    <div
      ref={resolvedRef}
      className={styles.stage}
      data-testid="landing-reach-motion"
      data-beat={beat}
      role="img"
      aria-label={m.home_reach_frame_aria()}
    >
      <div className={styles.canvas} style={{ "--reach-scale": scale } as CSSProperties}>
        <div className={styles.desktopShell} data-slot="laptop-mockup-card" data-variant="starlight" data-testid="landing-laptop-mockup">
          <div className={styles.laptopLid}>
            <div className={styles.laptopBezel}>
              <div className={styles.laptopScreen}>{laptop}</div>
            </div>
          </div>
          <div className={styles.laptopBase} aria-hidden="true">
            <span className={styles.laptopNotch} />
          </div>
        </div>
        <div className={styles.phone} data-slot="phone-mockup-card" data-variant="titanium" data-testid="landing-phone-mockup">
          {PHONE_BUTTON_CLASSES.map((className) => <span key={className} className={className} aria-hidden="true" />)}
          <div className={styles.phoneBezel}>
            <div className={styles.phoneScreen}>
              {phone}
              <span className={styles.phoneDynamicIsland} aria-hidden="true"><span /></span>
              <span className={styles.phoneHomeIndicator} aria-hidden="true" />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function LandingReachPoster() {
  return (
    <LandingReachFrame
      laptop={<LandingPoster poster="/landing/posters/server.webp" darkPoster="/landing/posters/server-dark.webp" width={1120} height={660} priority />}
      phone={<LandingPoster poster="/landing/posters/mobile.webp" darkPoster="/landing/posters/mobile-dark.webp" width={390} height={788} eager />}
    />
  )
}
