"use client"

import {
  community_settings_theme_festive_fairy_lights,
} from "#paraglide/messages/community_settings_theme_festive_fairy_lights"
import {
  community_settings_theme_festive_winter_snow,
} from "#paraglide/messages/community_settings_theme_festive_winter_snow"
import { memo, useId, type CSSProperties } from "react"
import { IconButton } from "@/components/ui/icon-button"
import festiveLights from "@/components/brand/festive-lights.module.css"
import safeZone from "./theme-safe-zone.module.css"
import {
  cycleFestiveLightsMode,
  triggerFestiveLightsSnowBurst,
  useFestiveLightsInteractiveState,
  type FestiveLightsLightMode,
} from "./festive-lights-state"

function useSvgId(prefix: string) {
  const raw = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  return (name: string) => `${prefix}-${raw}-${name}`
}

type BulbKey = "amber" | "red" | "teal" | "warm" | "pine"

interface FairyBulb {
  readonly cx: number
  readonly cy: number
  readonly tilt: number
  readonly colorVar: string
  readonly colorKey: BulbKey
  readonly label: string
}

const FAIRY_BULBS: readonly FairyBulb[] = [
  { cx: 24, cy: 522, tilt: 12, colorVar: "var(--festive-lights-bulb-amber)", colorKey: "amber", label: "Amber bulb 1" },
  { cx: 64, cy: 536, tilt: 7, colorVar: "var(--festive-lights-bulb-teal)", colorKey: "teal", label: "Teal bulb 2" },
  { cx: 106, cy: 545, tilt: 2, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red bulb 3" },
  { cx: 148, cy: 548, tilt: 0, colorVar: "var(--festive-lights-bulb-warm)", colorKey: "warm", label: "Warm bulb 4" },
  { cx: 190, cy: 544, tilt: -3, colorVar: "var(--festive-lights-bulb-pine)", colorKey: "pine", label: "Pine bulb 5" },
  { cx: 230, cy: 534, tilt: -8, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red bulb 6" },
  {
    cx: 264,
    cy: 520,
    tilt: -14,
    colorVar: "var(--festive-lights-bulb-amber)",
    colorKey: "amber",
    label: "Amber bulb 7",
  },
]

const MAIN_FAIRY_BULBS: readonly FairyBulb[] = [
  { cx: 56, cy: 3, tilt: 7, colorVar: "var(--festive-lights-bulb-amber)", colorKey: "amber", label: "Amber" },
  { cx: 144, cy: 5, tilt: 5, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red" },
  { cx: 236, cy: 7, tilt: 3, colorVar: "var(--festive-lights-bulb-teal)", colorKey: "teal", label: "Teal" },
  { cx: 332, cy: 8.5, tilt: 2, colorVar: "var(--festive-lights-bulb-warm)", colorKey: "warm", label: "Warm" },
  { cx: 430, cy: 9.5, tilt: 1, colorVar: "var(--festive-lights-bulb-pine)", colorKey: "pine", label: "Pine" },
  { cx: 528, cy: 10, tilt: 0, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red" },
  { cx: 626, cy: 9.5, tilt: -1, colorVar: "var(--festive-lights-bulb-amber)", colorKey: "amber", label: "Amber" },
  { cx: 724, cy: 8.5, tilt: -2, colorVar: "var(--festive-lights-bulb-teal)", colorKey: "teal", label: "Teal" },
  { cx: 820, cy: 7, tilt: -3, colorVar: "var(--festive-lights-bulb-warm)", colorKey: "warm", label: "Warm" },
  { cx: 912, cy: 5, tilt: -5, colorVar: "var(--festive-lights-bulb-pine)", colorKey: "pine", label: "Pine" },
  { cx: 1004, cy: 3, tilt: -7, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red" },
]

const SNOW_SPECKS: readonly (readonly [number, number, number, number])[] = [
  [36, 428, 1.3, 0.34],
  [92, 468, 1.1, 0.26],
  [172, 442, 1.4, 0.3],
  [244, 412, 1.2, 0.28],
  [54, 594, 1.4, 0.32],
  [124, 622, 1.1, 0.24],
  [212, 608, 1.5, 0.36],
  [258, 578, 1.1, 0.28],
  [84, 668, 1.2, 0.25],
  [184, 676, 1.3, 0.3],
]

interface SnowFlakeSpec {
  readonly leftPct: number
  readonly sizePx: number
  readonly delayMs: number
  readonly durationMs: number
  readonly driftPx: number
  readonly spinDeg: number
  readonly glyph: "dot" | "star" | "flake"
  readonly gold?: boolean
}

const SNOW_FLAKES: readonly SnowFlakeSpec[] = [
  { leftPct: 4, sizePx: 11, delayMs: 0, durationMs: 3200, driftPx: 26, spinDeg: 180, glyph: "flake" },
  { leftPct: 9, sizePx: 5, delayMs: 180, durationMs: 2800, driftPx: -18, spinDeg: 90, glyph: "dot" },
  { leftPct: 14, sizePx: 9, delayMs: 420, durationMs: 3500, driftPx: 32, spinDeg: -160, glyph: "star", gold: true },
  { leftPct: 19, sizePx: 13, delayMs: 110, durationMs: 3900, driftPx: -24, spinDeg: 220, glyph: "flake" },
  { leftPct: 24, sizePx: 6, delayMs: 560, durationMs: 2900, driftPx: 18, spinDeg: 120, glyph: "dot" },
  { leftPct: 29, sizePx: 12, delayMs: 260, durationMs: 3600, driftPx: -30, spinDeg: -200, glyph: "flake" },
  { leftPct: 34, sizePx: 8, delayMs: 740, durationMs: 3100, driftPx: 22, spinDeg: 140, glyph: "star", gold: true },
  { leftPct: 39, sizePx: 5, delayMs: 60, durationMs: 2700, driftPx: -14, spinDeg: 80, glyph: "dot" },
  { leftPct: 44, sizePx: 14, delayMs: 380, durationMs: 4000, driftPx: 28, spinDeg: 240, glyph: "flake" },
  { leftPct: 49, sizePx: 7, delayMs: 620, durationMs: 3000, driftPx: -22, spinDeg: -130, glyph: "dot" },
  { leftPct: 54, sizePx: 10, delayMs: 140, durationMs: 3400, driftPx: 20, spinDeg: 190, glyph: "star", gold: true },
  { leftPct: 59, sizePx: 12, delayMs: 500, durationMs: 3700, driftPx: -28, spinDeg: -210, glyph: "flake" },
  { leftPct: 64, sizePx: 5, delayMs: 820, durationMs: 2800, driftPx: 16, spinDeg: 95, glyph: "dot" },
  { leftPct: 69, sizePx: 13, delayMs: 220, durationMs: 3800, driftPx: -20, spinDeg: 170, glyph: "flake" },
  { leftPct: 74, sizePx: 9, delayMs: 680, durationMs: 3200, driftPx: 24, spinDeg: -150, glyph: "star", gold: true },
  { leftPct: 79, sizePx: 6, delayMs: 90, durationMs: 2950, driftPx: -16, spinDeg: 110, glyph: "dot" },
  { leftPct: 84, sizePx: 12, delayMs: 460, durationMs: 3650, driftPx: 28, spinDeg: 210, glyph: "flake" },
  { leftPct: 89, sizePx: 8, delayMs: 300, durationMs: 3300, driftPx: -26, spinDeg: -140, glyph: "star" },
  { leftPct: 94, sizePx: 11, delayMs: 580, durationMs: 3450, driftPx: 14, spinDeg: 180, glyph: "flake" },
  { leftPct: 12, sizePx: 10, delayMs: 980, durationMs: 3200, driftPx: -18, spinDeg: 160, glyph: "flake" },
  { leftPct: 31, sizePx: 6, delayMs: 1080, durationMs: 2800, driftPx: 24, spinDeg: -90, glyph: "dot" },
  { leftPct: 52, sizePx: 11, delayMs: 920, durationMs: 3400, driftPx: -22, spinDeg: 200, glyph: "flake" },
  { leftPct: 72, sizePx: 9, delayMs: 1120, durationMs: 3100, driftPx: 18, spinDeg: -170, glyph: "star", gold: true },
  { leftPct: 87, sizePx: 6, delayMs: 1020, durationMs: 2900, driftPx: -14, spinDeg: 120, glyph: "dot" },
]

function bulbAnimationClass(mode: FestiveLightsLightMode): string {
  if (mode === "chase") return festiveLights.bulbChase
  if (mode === "twinkle") return festiveLights.bulbTwinkle
  return ""
}

function bulbAnimationStyle(mode: FestiveLightsLightMode, index: number): CSSProperties | undefined {
  if (mode === "steady") return undefined
  if (mode === "chase") {
    return { animationDelay: `${index * 180}ms` }
  }
  const offsets = [0, 750, 320, 1280, 560, 1040, 210, 890, 440, 1180, 650]
  return { animationDelay: `${offsets[index % offsets.length]}ms` }
}

const BULB_PALETTE = [
  { key: "amber", colorVar: "var(--festive-lights-bulb-amber)" },
  { key: "red", colorVar: "var(--festive-lights-bulb-red)" },
  { key: "teal", colorVar: "var(--festive-lights-bulb-teal)" },
  { key: "warm", colorVar: "var(--festive-lights-bulb-warm)" },
  { key: "pine", colorVar: "var(--festive-lights-bulb-pine)" },
] as const

type BulbGlowSpec = {
  readonly offsetMid: string
  readonly opacities: Readonly<Record<(typeof BULB_PALETTE)[number]["key"], readonly [number, number]>>
}

function FairyBulbGlowDefs({ prefix, spec }: { prefix: string; spec: BulbGlowSpec }) {
  return (
    <>
      {BULB_PALETTE.map(({ key, colorVar }) => {
        const [op0, opMid] = spec.opacities[key]
        return (
          <radialGradient key={key} id={`${prefix}-${key}`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={colorVar} stopOpacity={op0} />
            <stop offset={spec.offsetMid} stopColor={colorVar} stopOpacity={opMid} />
            <stop offset="100%" stopColor={colorVar} stopOpacity="0" />
          </radialGradient>
        )
      })}
    </>
  )
}

function buildSunburstRays(
  cx: number,
  cy: number,
  radius: number,
  count: number,
  halfWidthDeg: number,
  angleForIndex: (index: number) => number,
): string[] {
  return Array.from({ length: count }, (_, index) => {
    const midDeg = angleForIndex(index)
    const a1 = ((midDeg - halfWidthDeg) * Math.PI) / 180
    const a2 = ((midDeg + halfWidthDeg) * Math.PI) / 180
    const x1 = (cx + Math.cos(a1) * radius).toFixed(1)
    const y1 = (cy + Math.sin(a1) * radius).toFixed(1)
    const x2 = (cx + Math.cos(a2) * radius).toFixed(1)
    const y2 = (cy + Math.sin(a2) * radius).toFixed(1)
    return `${cx},${cy} ${x1},${y1} ${x2},${y2}`
  })
}

interface BulbGeometry {
  readonly glowCy: number
  readonly glowR: number
  readonly capX: number
  readonly capY: number
  readonly capW: number
  readonly capH: number
  readonly capRx: number
  readonly capStrokeOpacity: number
  readonly capStrokeWidth: number
  readonly bodyPath: string
  readonly sheenCx: number
  readonly sheenCy: number
  readonly sheenRx: number
  readonly sheenRy: number
  readonly sheenOpacity: number
}

function FairyBulbStrand({
  bulbs,
  glowPrefix,
  mode,
  geometry,
}: {
  bulbs: readonly FairyBulb[]
  glowPrefix: string
  mode: FestiveLightsLightMode
  geometry: BulbGeometry
}) {
  return (
    <>
      {bulbs.map((bulb, idx) => (
        <g key={idx} transform={`translate(${bulb.cx} ${bulb.cy}) rotate(${bulb.tilt})`}>
          <g className={bulbAnimationClass(mode)} style={bulbAnimationStyle(mode, idx)}>
            <circle
              cx="0"
              cy={geometry.glowCy}
              r={geometry.glowR}
              fill={`url(#${glowPrefix}-${bulb.colorKey})`}
            />
            <rect
              x={geometry.capX}
              y={geometry.capY}
              width={geometry.capW}
              height={geometry.capH}
              rx={geometry.capRx}
              fill="var(--festive-lights-cord)"
              stroke="var(--festive-lights-bulb-cap-stroke)"
              strokeOpacity={geometry.capStrokeOpacity}
              strokeWidth={geometry.capStrokeWidth}
            />
            <path d={geometry.bodyPath} fill={bulb.colorVar} />
            <ellipse
              cx={geometry.sheenCx}
              cy={geometry.sheenCy}
              rx={geometry.sheenRx}
              ry={geometry.sheenRy}
              fill="var(--festive-lights-bulb-sheen)"
              opacity={geometry.sheenOpacity}
            />
          </g>
        </g>
      ))}
    </>
  )
}

const SIDEBAR_GLOW_SPEC: BulbGlowSpec = {
  offsetMid: "48%",
  opacities: {
    amber: [0.64, 0.2],
    red: [0.64, 0.2],
    teal: [0.6, 0.18],
    warm: [0.6, 0.18],
    pine: [0.56, 0.16],
  },
}

const MAIN_GLOW_SPEC: BulbGlowSpec = {
  offsetMid: "50%",
  opacities: {
    amber: [0.46, 0.12],
    red: [0.46, 0.12],
    teal: [0.42, 0.1],
    warm: [0.44, 0.11],
    pine: [0.42, 0.1],
  },
}

const INVITE_GLOW_SPEC: BulbGlowSpec = {
  offsetMid: "48%",
  opacities: {
    amber: [0.62, 0.18],
    red: [0.62, 0.18],
    teal: [0.58, 0.16],
    warm: [0.58, 0.16],
    pine: [0.54, 0.15],
  },
}

const SIDEBAR_BULB_GEOMETRY: BulbGeometry = {
  glowCy: 8, glowR: 24,
  capX: -2.5, capY: -1, capW: 5, capH: 4, capRx: 1, capStrokeOpacity: 0.22, capStrokeWidth: 0.6,
  bodyPath: "M0 3 C3.6 3 4.8 7.5 3.6 11.2 C2.6 13.8 -2.6 13.8 -3.6 11.2 C-4.8 7.5 -3.6 3 0 3 Z",
  sheenCx: -1.1, sheenCy: 7.2, sheenRx: 1, sheenRy: 2.2, sheenOpacity: 0.6,
}

const MAIN_BULB_GEOMETRY: BulbGeometry = {
  glowCy: 5.5, glowR: 14,
  capX: -1.8, capY: -0.5, capW: 3.6, capH: 2.6, capRx: 0.7, capStrokeOpacity: 0.22, capStrokeWidth: 0.45,
  bodyPath: "M0 2 C2.4 2 3.3 5 2.4 7.8 C1.7 9.6 -1.7 9.6 -2.4 7.8 C-3.3 5 -2.4 2 0 2 Z",
  sheenCx: -0.7, sheenCy: 4.8, sheenRx: 0.65, sheenRy: 1.4, sheenOpacity: 0.52,
}

const INVITE_BULB_GEOMETRY: BulbGeometry = {
  glowCy: 10, glowR: 34,
  capX: -3.5, capY: -1, capW: 7, capH: 5, capRx: 1.2, capStrokeOpacity: 0.24, capStrokeWidth: 0.7,
  bodyPath: "M0 4 C5 4 6.6 10.5 5 15.6 C3.6 19.2 -3.6 19.2 -5 15.6 C-6.6 10.5 -5 4 0 4 Z",
  sheenCx: -1.5, sheenCy: 9.8, sheenRx: 1.3, sheenRy: 3, sheenOpacity: 0.55,
}

/**
 * Festive Lights channel-panel SVG stage backdrop (strictly non-interactive):
 * - Warm glowing vintage Christmas fairy light bulbs draped on a catenary wire
 * - Radial tungsten sunburst rays, snowfall specks, diamond stars (✦), and
 *   bottom gold marquee pin-lights (▪)
 */
export const FestiveLightsSidebarBackdrop = memo(function FestiveLightsSidebarBackdrop() {
  const { lightMode } = useFestiveLightsInteractiveState()
  const id = useSvgId("festive-lights-sb")
  const sidebarGlowId = id("glow")
  const sidebarRaysId = id("rays")
  const bulbGlowPrefix = id("bulb")
  const rays = buildSunburstRays(144, 635, 720, 13, 2.6, (index) => -164 + (148 * index) / 12)

  return (
    <div
      data-theme-decoration="festive-lights-sidebar"
      className={safeZone.sidebarHost}
    >
      <div className={safeZone.sidebarSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.sidebarMotif}>
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 280 720"
            preserveAspectRatio="xMidYMax slice"
            fill="none"
          >
            <defs>
              <radialGradient id={sidebarGlowId} cx="52%" cy="88%" r="54%">
                <stop offset="0%" stopColor="var(--festive-lights-gold)" stopOpacity="0.08" />
                <stop offset="44%" stopColor="var(--muted-foreground)" stopOpacity="0.025" />
                <stop offset="100%" stopColor="var(--sidebar)" stopOpacity="0" />
              </radialGradient>
              <radialGradient id={sidebarRaysId} cx="52%" cy="88%" r="72%">
                <stop offset="0%" stopColor="var(--festive-lights-ray-color)" stopOpacity="0.06" />
                <stop offset="54%" stopColor="var(--festive-lights-gold)" stopOpacity="0.022" />
                <stop offset="100%" stopColor="var(--festive-lights-gold)" stopOpacity="0" />
              </radialGradient>
              <FairyBulbGlowDefs prefix={bulbGlowPrefix} spec={SIDEBAR_GLOW_SPEC} />
            </defs>

            {/* Warm stage sunburst rays */}
            <g aria-hidden="true">
              <rect x="0" y="0" width="280" height="720" fill={`url(#${sidebarGlowId})`} />
              <g fill={`url(#${sidebarRaysId})`}>
                {rays.map((points, i) => (
                  <polygon key={i} points={points} />
                ))}
              </g>

              {/* Winter snowfall specks */}
              {SNOW_SPECKS.map(([x, y, r, opacity], idx) => (
                <circle
                  key={idx}
                  cx={x}
                  cy={y}
                  r={r}
                  fill="var(--festive-lights-snow-color)"
                  opacity={opacity}
                />
              ))}

              {/* 4-point studio diamond stars */}
              <path
                d="M236 456 L238.5 463.5 L246 466 L238.5 468.5 L236 476 L233.5 468.5 L226 466 L233.5 463.5 Z"
                fill="var(--festive-lights-vermilion)"
                opacity="0.6"
              />
              <path
                d="M44 474 L45.5 478.5 L50 480 L45.5 481.5 L44 486 L42.5 481.5 L38 480 L42.5 478.5 Z"
                fill="var(--festive-lights-gold)"
                opacity="0.52"
              />

              {/* Vintage fairy light catenary wire */}
              <path
                d="M-8 504 Q142 562 288 500"
                stroke="var(--festive-lights-cord)"
                strokeWidth="1.6"
                opacity="0.88"
              />
            </g>

            {/* Vintage glowing Christmas fairy lights (decorative, pointer-events-none) */}
            <g aria-hidden="true">
              <FairyBulbStrand
                bulbs={FAIRY_BULBS}
                glowPrefix={bulbGlowPrefix}
                mode={lightMode}
                geometry={SIDEBAR_BULB_GEOMETRY}
              />
            </g>
          </svg>

          {/* Bottom gold marquee square pin-lights */}
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0.5 h-1.5 w-full opacity-45"
            viewBox="0 0 280 6"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
          >
            {[18, 54, 90, 126, 162, 198, 234, 266].map((x) => (
              <rect key={x} x={x} y="1.5" width="3" height="3" fill="var(--festive-lights-gold)" />
            ))}
          </svg>
        </div>
      </div>
    </div>
  )
})

/**
 * Compact Festive Lights Easter egg footer controls mounted in normal flex flow below
 * the scrollable channel list so they never overlap or intercept channel clicks.
 */
export function FestiveLightsSidebarControls() {
  const { lightMode } = useFestiveLightsInteractiveState()
  return (
    <div
      data-slot="festive-lights-controls"
      className="flex items-center justify-center gap-2 px-3 py-1.5"
    >
      <IconButton
        variant="ghost"
        size="icon-xs"
        tooltip="❄"
        onClick={triggerFestiveLightsSnowBurst}
        aria-label={community_settings_theme_festive_winter_snow()}
        className={festiveLights.easterEggIconBtn}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93L4.93 19.07" />
        </svg>
      </IconButton>
      <IconButton
        variant="ghost"
        size="icon-xs"
        tooltip="✦"
        onClick={cycleFestiveLightsMode}
        aria-label={community_settings_theme_festive_fairy_lights()}
        data-light-mode={lightMode}
        className={festiveLights.easterEggIconBtn}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2Z" />
          {lightMode !== "steady" && (
            <path d="M12 6v2M8.5 9.5l1.4 1.4M15.5 9.5l-1.4 1.4" strokeWidth="1.6" />
          )}
        </svg>
      </IconButton>
    </div>
  )
}

/**
 * Festive Lights main message-panel stage overlay:
 * - Vintage glowing Christmas fairy lights draped cleanly below the 48px channel
 *   header divider (synced live with sidebar Twinkle / Chase / Steady mode)
 * - Subtle top-corner 4-point diamond stars (✦)
 * - On-demand GPU snowfall burst (4.6s, pointer-events: none) triggered by the
 *   "❄ Snow" stamp or festive chat messages (🎄 / happy holidays / merry christmas)
 */
export const FestiveLightsMainBackdrop = memo(function FestiveLightsMainBackdrop() {
  const { lightMode, snowActive, snowBurstId } = useFestiveLightsInteractiveState()
  const id = useSvgId("festive-lights-main")
  const bulbGlowPrefix = id("bulb")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="festive-lights-main"
      className={safeZone.mainHost}
    >
      {/* Slim vintage Christmas fairy lights hugging the pane header seam, hidden <480px */}
      <div data-safe-zone-motif="" className={safeZone.mainMotif}>
        <svg
          className={safeZone.mainHeaderGarland}
          viewBox="0 0 1060 28"
          preserveAspectRatio="xMidYMin slice"
          fill="none"
        >
          <defs>
            <FairyBulbGlowDefs prefix={bulbGlowPrefix} spec={MAIN_GLOW_SPEC} />
          </defs>

          <path
            d="M-16 0.5 Q530 19 1076 0.5"
            stroke="var(--festive-lights-cord)"
            strokeWidth="1.3"
            opacity="0.76"
          />

          <FairyBulbStrand
            bulbs={MAIN_FAIRY_BULBS}
            glowPrefix={bulbGlowPrefix}
            mode={lightMode}
            geometry={MAIN_BULB_GEOMETRY}
          />

          {/* Subtle corner 4-point studio diamond stars */}
          <path
            d="M18 14 L19.2 17.6 L22.8 18.8 L19.2 20 L18 23.6 L16.8 20 L13.2 18.8 L16.8 17.6 Z"
            fill="var(--festive-lights-gold)"
            opacity="0.38"
          />
          <path
            d="M1042 14 L1043.2 17.6 L1046.8 18.8 L1043.2 20 L1042 23.6 L1040.8 20 L1037.2 18.8 L1040.8 17.6 Z"
            fill="var(--festive-lights-vermilion)"
            opacity="0.42"
          />
        </svg>
      </div>

      {/* On-demand GPU snowfall burst across the message panel */}
      {snowActive && (
        <div
          key={snowBurstId}
          data-slot="festive-lights-snow-burst"
          className="pointer-events-none absolute inset-0 overflow-hidden"
        >
          {SNOW_FLAKES.map((flake, index) => (
            <span
              key={index}
              className={festiveLights.snowFlake}
              style={{
                left: `${flake.leftPct}%`,
                fontSize: `${flake.sizePx}px`,
                color: flake.gold ? "var(--festive-lights-gold-ink)" : "var(--festive-lights-snow-color)",
                animationDelay: `${flake.delayMs}ms`,
                animationDuration: `${flake.durationMs}ms`,
                ["--snow-drift" as string]: `${flake.driftPx}px`,
                ["--snow-spin" as string]: `${flake.spinDeg}deg`,
              }}
            >
              {flake.glyph === "flake" ? "❄" : flake.glyph === "star" ? "✦" : "•"}
            </span>
          ))}
        </div>
      )}
    </div>
  )
})

const INVITE_FAIRY_BULBS: readonly FairyBulb[] = [
  { cx: 120, cy: 26, tilt: 12, colorVar: "var(--festive-lights-bulb-amber)", colorKey: "amber", label: "Amber" },
  { cx: 260, cy: 52, tilt: 8, colorVar: "var(--festive-lights-bulb-teal)", colorKey: "teal", label: "Teal" },
  { cx: 410, cy: 70, tilt: 4, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red" },
  { cx: 565, cy: 80, tilt: 1, colorVar: "var(--festive-lights-bulb-warm)", colorKey: "warm", label: "Warm" },
  { cx: 720, cy: 84, tilt: 0, colorVar: "var(--festive-lights-bulb-pine)", colorKey: "pine", label: "Pine" },
  { cx: 875, cy: 80, tilt: -1, colorVar: "var(--festive-lights-bulb-red)", colorKey: "red", label: "Red" },
  { cx: 1030, cy: 70, tilt: -4, colorVar: "var(--festive-lights-bulb-amber)", colorKey: "amber", label: "Amber" },
  { cx: 1180, cy: 52, tilt: -8, colorVar: "var(--festive-lights-bulb-teal)", colorKey: "teal", label: "Teal" },
  { cx: 1320, cy: 26, tilt: -12, colorVar: "var(--festive-lights-bulb-warm)", colorKey: "warm", label: "Warm" },
]

/**
 * Festive Lights full-stage backdrop for `/c/invite/:token`:
 * - Vintage glowing Christmas fairy lights draped across the top of the viewport
 * - Centered warm tungsten sunburst rays radiating behind the invite card
 * - Subtle snowfall specks, 4-point studio diamond stars, and marquee pin-lights
 */
export function FestiveLightsInviteBackdrop() {
  const id = useSvgId("festive-lights-inv")
  const stageGlowId = id("stage-glow")
  const raysId = id("rays")
  const bulbGlowPrefix = id("bulb")
  const rays = buildSunburstRays(720, 440, 960, 18, 3.2, (index) => (360 * index) / 18)

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="festive-lights-invite"
      className={safeZone.inviteHost}
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1440 900"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={stageGlowId} cx="50%" cy="49%" r="44%">
            <stop offset="0%" stopColor="var(--festive-lights-gold)" stopOpacity="0.16" />
            <stop offset="45%" stopColor="var(--muted-foreground)" stopOpacity="0.05" />
            <stop offset="100%" stopColor="var(--background)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={raysId} cx="50%" cy="49%" r="58%">
            <stop offset="0%" stopColor="var(--festive-lights-ray-color)" stopOpacity="0.1" />
            <stop offset="55%" stopColor="var(--festive-lights-gold)" stopOpacity="0.035" />
            <stop offset="100%" stopColor="var(--festive-lights-gold)" stopOpacity="0" />
          </radialGradient>
        </defs>

        <rect x="0" y="0" width="1440" height="900" fill={`url(#${stageGlowId})`} />
        <g fill={`url(#${raysId})`}>
          {rays.map((points, i) => (
            <polygon key={i} points={points} />
          ))}
        </g>
      </svg>

      <div className={safeZone.inviteSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.inviteMotif}>
          <svg
            className="absolute inset-0 h-full w-full"
            viewBox="0 0 1440 900"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
          >
            <defs>
              <FairyBulbGlowDefs prefix={bulbGlowPrefix} spec={INVITE_GLOW_SPEC} />
            </defs>

            {/* Draped vintage Christmas fairy lights across the top edge */}
            <path
              d="M-20 4 Q720 148 1460 4"
              stroke="var(--festive-lights-cord)"
              strokeWidth="2.2"
              opacity="0.9"
            />
            <FairyBulbStrand
              bulbs={INVITE_FAIRY_BULBS}
              glowPrefix={bulbGlowPrefix}
              mode="twinkle"
              geometry={INVITE_BULB_GEOMETRY}
            />

            {/* Studio 4-point diamond stars */}
            <path
              d="M286 244 L289 253 L298 256 L289 259 L286 268 L283 259 L274 256 L283 253 Z"
              fill="var(--festive-lights-vermilion)"
              opacity="0.55"
            />
            <path
              d="M1152 288 L1154.5 295.5 L1162 298 L1154.5 300.5 L1152 308 L1149.5 300.5 L1142 298 L1149.5 295.5 Z"
              fill="var(--festive-lights-gold)"
              opacity="0.48"
            />
            <path
              d="M342 664 L344 670 L350 672 L344 674 L342 680 L340 674 L334 672 L340 670 Z"
              fill="var(--festive-lights-teal)"
              opacity="0.42"
            />
            <path
              d="M1088 648 L1090 654 L1096 656 L1090 658 L1088 664 L1086 658 L1080 656 L1086 654 Z"
              fill="var(--festive-lights-vermilion)"
              opacity="0.46"
            />
          </svg>

          {/* Bottom gold marquee pin-lights */}
          <svg
            className="absolute inset-x-0 bottom-3 h-2 w-full opacity-45"
            viewBox="0 0 1440 8"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
          >
            {Array.from({ length: 24 }, (_, i) => 30 + i * 60).map((x) => (
              <rect key={x} x={x} y="2" width="4" height="4" fill="var(--festive-lights-gold)" />
            ))}
          </svg>
        </div>
      </div>
    </div>
  )
}
