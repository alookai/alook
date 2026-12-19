"use client"

import { useRef, type CSSProperties, type ReactNode, type RefObject } from "react"
import { useTheme } from "next-themes"
import { useElementScale } from "@/hooks/use-element-scale"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import mediaStyles from "./deferred-landing-media.module.css"
import styles from "./landing-reach-motion.module.css"

export function LandingPoster({
  poster,
  darkPoster,
  width,
  height,
  priority = false,
  alt = "",
}: {
  poster: string
  darkPoster: string
  width: number
  height: number
  priority?: boolean
  alt?: string
}) {
  const { theme } = useTheme()
  const hydrated = useHydratedClient()
  const explicitTheme = hydrated && (theme === "light" || theme === "dark") ? theme : null

  return (
    <div style={{ width: "100%", aspectRatio: `${width} / ${height}` }}>
      {priority ? (
        explicitTheme ? (
          <img
            src={explicitTheme === "dark" ? darkPoster : poster}
            width={width}
            height={height}
            alt={alt}
            className="block h-auto w-full"
            fetchPriority="high"
            decoding="async"
          />
        ) : (
          <picture className="block w-full">
            <source media="(prefers-color-scheme: dark)" srcSet={darkPoster} />
            <img
              src={poster}
              width={width}
              height={height}
              alt={alt}
              className="block h-auto w-full"
              fetchPriority="high"
              decoding="async"
            />
          </picture>
        )
      ) : (
        <>
          <img
            src={poster}
            width={width}
            height={height}
            alt={alt}
            className={mediaStyles.lightPoster}
            loading="lazy"
            decoding="async"
          />
          <img
            src={darkPoster}
            width={width}
            height={height}
            alt={alt}
            className={mediaStyles.darkPoster}
            loading="lazy"
            decoding="async"
          />
        </>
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
      aria-label="The same Alook room updating on desktop and mobile"
    >
      <div className={styles.canvas} style={{ "--reach-scale": scale } as CSSProperties}>
        <div
          className={styles.desktopShell}
          data-slot="laptop-mockup-card"
          data-variant="starlight"
          data-testid="landing-laptop-mockup"
        >
          <div className={styles.laptopLid}>
            <div className={styles.laptopBezel}>
              <div className={styles.laptopScreen}>{laptop}</div>
            </div>
          </div>
          <div className={styles.laptopBase} aria-hidden="true">
            <span className={styles.laptopNotch} />
          </div>
        </div>

        <div
          className={styles.phone}
          data-slot="phone-mockup-card"
          data-variant="titanium"
          data-testid="landing-phone-mockup"
        >
          <span className={styles.phoneMuteButton} aria-hidden="true" />
          <span className={styles.phoneVolumeUpButton} aria-hidden="true" />
          <span className={styles.phoneVolumeDownButton} aria-hidden="true" />
          <span className={styles.phonePowerButton} aria-hidden="true" />
          <div className={styles.phoneBezel}>
            <div className={styles.phoneScreen}>
              {phone}
              <span className={styles.phoneDynamicIsland} aria-hidden="true">
                <span />
              </span>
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
      laptop={
        <LandingPoster
          poster="/landing/posters/server.webp"
          darkPoster="/landing/posters/server-dark.webp"
          width={1120}
          height={660}
          priority
        />
      }
      phone={
        <LandingPoster
          poster="/landing/posters/mobile.webp"
          darkPoster="/landing/posters/mobile-dark.webp"
          width={390}
          height={788}
        />
      }
    />
  )
}
