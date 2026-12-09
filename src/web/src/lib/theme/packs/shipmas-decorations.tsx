"use client"

import type { CSSProperties } from "react"
import { IconButton } from "@/components/ui/icon-button"
import shipmas from "@/components/brand/shipmas.module.css"
import {
  cycleShipmasLightMode,
  toggleShipmasSidebarBulb,
  triggerShipmasSnowBurst,
  useShipmasInteractiveState,
  type ShipmasLightMode,
} from "./shipmas-state"

interface FairyBulb {
  readonly cx: number
  readonly cy: number
  readonly tilt: number
  readonly colorVar: string
  readonly glowId: string
  readonly label: string
}

const FAIRY_BULBS: readonly FairyBulb[] = [
  { cx: 24, cy: 522, tilt: 12, colorVar: "var(--shipmas-bulb-amber)", glowId: "shipmas-glow-amber", label: "Amber bulb 1" },
  { cx: 64, cy: 536, tilt: 7, colorVar: "var(--shipmas-bulb-teal)", glowId: "shipmas-glow-teal", label: "Teal bulb 2" },
  { cx: 106, cy: 545, tilt: 2, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-glow-red", label: "Red bulb 3" },
  { cx: 148, cy: 548, tilt: 0, colorVar: "var(--shipmas-bulb-warm)", glowId: "shipmas-glow-warm", label: "Warm bulb 4" },
  { cx: 190, cy: 544, tilt: -3, colorVar: "var(--shipmas-bulb-pine)", glowId: "shipmas-glow-pine", label: "Pine bulb 5" },
  { cx: 230, cy: 534, tilt: -8, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-glow-red", label: "Red bulb 6" },
  { cx: 264, cy: 520, tilt: -14, colorVar: "var(--shipmas-bulb-amber)", glowId: "shipmas-glow-amber", label: "Amber bulb 7" },
]

const MAIN_FAIRY_BULBS: readonly FairyBulb[] = [
  { cx: 56, cy: 3, tilt: 7, colorVar: "var(--shipmas-bulb-amber)", glowId: "shipmas-main-amber", label: "Amber" },
  { cx: 144, cy: 5, tilt: 5, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-main-red", label: "Red" },
  { cx: 236, cy: 7, tilt: 3, colorVar: "var(--shipmas-bulb-teal)", glowId: "shipmas-main-teal", label: "Teal" },
  { cx: 332, cy: 8.5, tilt: 2, colorVar: "var(--shipmas-bulb-warm)", glowId: "shipmas-main-warm", label: "Warm" },
  { cx: 430, cy: 9.5, tilt: 1, colorVar: "var(--shipmas-bulb-pine)", glowId: "shipmas-main-pine", label: "Pine" },
  { cx: 528, cy: 10, tilt: 0, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-main-red", label: "Red" },
  { cx: 626, cy: 9.5, tilt: -1, colorVar: "var(--shipmas-bulb-amber)", glowId: "shipmas-main-amber", label: "Amber" },
  { cx: 724, cy: 8.5, tilt: -2, colorVar: "var(--shipmas-bulb-teal)", glowId: "shipmas-main-teal", label: "Teal" },
  { cx: 820, cy: 7, tilt: -3, colorVar: "var(--shipmas-bulb-warm)", glowId: "shipmas-main-warm", label: "Warm" },
  { cx: 912, cy: 5, tilt: -5, colorVar: "var(--shipmas-bulb-pine)", glowId: "shipmas-main-pine", label: "Pine" },
  { cx: 1004, cy: 3, tilt: -7, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-main-red", label: "Red" },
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

function bulbAnimationClass(mode: ShipmasLightMode, dimmed: boolean): string {
  if (dimmed) return shipmas.bulbDimmed
  if (mode === "chase") return shipmas.bulbChase
  if (mode === "twinkle") return shipmas.bulbTwinkle
  return ""
}

function bulbAnimationStyle(mode: ShipmasLightMode, index: number, dimmed: boolean): CSSProperties | undefined {
  if (dimmed || mode === "steady") return undefined
  if (mode === "chase") {
    return { animationDelay: `${index * 180}ms` }
  }
  const offsets = [0, 750, 320, 1280, 560, 1040, 210, 890, 440, 1180, 650]
  return { animationDelay: `${offsets[index % offsets.length]}ms` }
}

/**
 * Shipmas channel-panel SVG stage decoration & interactive holiday controls:
 * - Warm glowing vintage Christmas fairy light bulbs draped on a catenary wire
 *   (click any bulb to toggle it on/off)
 * - Compact vintage "✦ Snow" & light-mode stamp pills synced with the main
 *   message panel's top fairy lights & GPU snowfall burst
 * - Radial tungsten sunburst rays, snowfall specks, diamond stars (✦), and
 *   bottom gold marquee pin-lights (▪)
 */
export function ShipmasSidebarBackdrop() {
  const { lightMode, dimmedBulbs } = useShipmasInteractiveState()
  const cx = 144
  const cy = 635
  const rayRadius = 720
  const rayCount = 13
  const startDeg = -164
  const endDeg = -16
  const rays = Array.from({ length: rayCount }, (_, index) => {
    const midDeg = startDeg + ((endDeg - startDeg) * index) / (rayCount - 1)
    const halfWidthDeg = 2.6
    const a1 = ((midDeg - halfWidthDeg) * Math.PI) / 180
    const a2 = ((midDeg + halfWidthDeg) * Math.PI) / 180
    const x1 = (cx + Math.cos(a1) * rayRadius).toFixed(1)
    const y1 = (cy + Math.sin(a1) * rayRadius).toFixed(1)
    const x2 = (cx + Math.cos(a2) * rayRadius).toFixed(1)
    const y2 = (cy + Math.sin(a2) * rayRadius).toFixed(1)
    return `${cx},${cy} ${x1},${y1} ${x2},${y2}`
  })

  return (
    <div
      data-theme-decoration="shipmas-sidebar"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full"
        viewBox="0 0 280 720"
        preserveAspectRatio="xMidYMax slice"
        fill="none"
      >
        <defs>
          <radialGradient id="shipmas-sidebar-glow" cx="52%" cy="88%" r="58%">
            <stop offset="0%" stopColor="var(--shipmas-gold)" stopOpacity="0.2" />
            <stop offset="44%" stopColor="var(--muted-foreground)" stopOpacity="0.06" />
            <stop offset="100%" stopColor="var(--sidebar)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-sidebar-rays" cx="52%" cy="88%" r="76%">
            <stop offset="0%" stopColor="var(--shipmas-cream)" stopOpacity="0.12" />
            <stop offset="54%" stopColor="var(--shipmas-gold)" stopOpacity="0.045" />
            <stop offset="100%" stopColor="var(--shipmas-gold)" stopOpacity="0" />
          </radialGradient>

          <radialGradient id="shipmas-glow-amber" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0.64" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0.2" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-glow-red" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0.64" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0.2" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-glow-teal" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0.6" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-glow-warm" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0.6" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-glow-pine" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0.56" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Warm stage sunburst rays */}
        <g aria-hidden="true">
          <rect x="0" y="0" width="280" height="720" fill="url(#shipmas-sidebar-glow)" />
          <g fill="url(#shipmas-sidebar-rays)">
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
              fill="var(--shipmas-cream)"
              opacity={opacity}
            />
          ))}

          {/* 4-point studio diamond stars (✦) */}
          <path
            d="M236 456 L238.5 463.5 L246 466 L238.5 468.5 L236 476 L233.5 468.5 L226 466 L233.5 463.5 Z"
            fill="var(--shipmas-vermilion)"
            opacity="0.6"
          />
          <path
            d="M44 474 L45.5 478.5 L50 480 L45.5 481.5 L44 486 L42.5 481.5 L38 480 L42.5 478.5 Z"
            fill="var(--shipmas-gold)"
            opacity="0.52"
          />

          {/* Vintage fairy light catenary wire */}
          <path
            d="M-8 504 Q142 562 288 500"
            stroke="var(--shipmas-cord)"
            strokeWidth="1.6"
            opacity="0.88"
          />
        </g>

        {/* Interactive vintage glowing Christmas fairy lights */}
        {FAIRY_BULBS.map((bulb, idx) => {
          const dimmed = dimmedBulbs.has(idx)
          return (
            <g
              key={idx}
              role="button"
              tabIndex={-1}
              aria-label={`Toggle ${bulb.label}`}
              aria-pressed={!dimmed}
              onClick={() => toggleShipmasSidebarBulb(idx)}
              transform={`translate(${bulb.cx} ${bulb.cy}) rotate(${bulb.tilt})`}
              className={`pointer-events-auto cursor-pointer ${shipmas.interactiveBulb}`}
            >
              {/* Generous invisible hit circle for easy clicking */}
              <circle cx="0" cy="8" r="15" fill="transparent" />
              <g
                className={bulbAnimationClass(lightMode, dimmed)}
                style={bulbAnimationStyle(lightMode, idx, dimmed)}
              >
                {!dimmed && <circle cx="0" cy="8" r="24" fill={`url(#${bulb.glowId})`} />}
                <rect
                  x="-2.5"
                  y="-1"
                  width="5"
                  height="4"
                  rx="1"
                  fill="var(--shipmas-cord)"
                  stroke="var(--shipmas-cream)"
                  strokeOpacity="0.22"
                  strokeWidth="0.6"
                />
                <path
                  d="M0 3 C3.6 3 4.8 7.5 3.6 11.2 C2.6 13.8 -2.6 13.8 -3.6 11.2 C-4.8 7.5 -3.6 3 0 3 Z"
                  fill={bulb.colorVar}
                />
                <ellipse
                  cx="-1.1"
                  cy="7.2"
                  rx="1"
                  ry="2.2"
                  fill="var(--shipmas-cream)"
                  opacity={dimmed ? 0.16 : 0.6}
                />
              </g>
            </g>
          )
        })}
      </svg>

      {/* Subtle icon-only Shipmas Easter egg keys above the user bar */}
      <div
        data-slot="shipmas-controls"
        className="pointer-events-none absolute inset-x-3 bottom-20 flex items-center justify-center gap-2"
      >
        <IconButton
          variant="ghost"
          size="icon-xs"
          tooltip="❄"
          onClick={triggerShipmasSnowBurst}
          aria-label="Winter snow"
          className={`pointer-events-auto ${shipmas.easterEggIconBtn}`}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93L4.93 19.07" />
          </svg>
        </IconButton>
        <IconButton
          variant="ghost"
          size="icon-xs"
          tooltip="✦"
          onClick={cycleShipmasLightMode}
          aria-label="Fairy lights"
          data-light-mode={lightMode}
          className={`pointer-events-auto ${shipmas.easterEggIconBtn}`}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2Z" />
            {lightMode !== "steady" && (
              <path d="M12 6v2M8.5 9.5l1.4 1.4M15.5 9.5l-1.4 1.4" strokeWidth="1.6" />
            )}
          </svg>
        </IconButton>
      </div>

      {/* Bottom gold marquee square pin-lights (▪ ▪ ▪) */}
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0.5 h-1.5 w-full opacity-45"
        viewBox="0 0 280 6"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        {[18, 54, 90, 126, 162, 198, 234, 266].map((x) => (
          <rect key={x} x={x} y="1.5" width="3" height="3" fill="var(--shipmas-gold)" />
        ))}
      </svg>
    </div>
  )
}

/**
 * Shipmas main message-panel stage overlay:
 * - Vintage glowing Christmas fairy lights draped cleanly below the 48px channel
 *   header divider (synced live with sidebar Twinkle / Chase / Steady mode)
 * - Subtle top-corner 4-point diamond stars (✦)
 * - On-demand GPU snowfall burst (4.6s, pointer-events: none) triggered by the
 *   "❄ Snow" stamp or festive chat messages (🎄 / shipmas / merry christmas)
 */
export function ShipmasMainBackdrop() {
  const { lightMode, snowActive, snowBurstId } = useShipmasInteractiveState()

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="shipmas-main"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      {/* Slim vintage Christmas fairy lights hugging the 48px channel header seam */}
      <svg
        className="pointer-events-none absolute inset-x-0 top-11.75 h-7 w-full opacity-90"
        viewBox="0 0 1060 28"
        preserveAspectRatio="xMidYMin slice"
        fill="none"
      >
        <defs>
          <radialGradient id="shipmas-main-amber" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0.46" />
            <stop offset="50%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0.12" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-main-red" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0.46" />
            <stop offset="50%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0.12" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-main-teal" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0.42" />
            <stop offset="50%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0.1" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-main-warm" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0.44" />
            <stop offset="50%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0.11" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-main-pine" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0.42" />
            <stop offset="50%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0.1" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0" />
          </radialGradient>
        </defs>

        <path
          d="M-16 0.5 Q530 19 1076 0.5"
          stroke="var(--shipmas-cord)"
          strokeWidth="1.3"
          opacity="0.76"
        />

        {MAIN_FAIRY_BULBS.map((bulb, idx) => (
          <g key={idx} transform={`translate(${bulb.cx} ${bulb.cy}) rotate(${bulb.tilt})`}>
            <g
              className={bulbAnimationClass(lightMode, false)}
              style={bulbAnimationStyle(lightMode, idx, false)}
            >
              <circle cx="0" cy="5.5" r="14" fill={`url(#${bulb.glowId})`} />
              <rect
                x="-1.8"
                y="-0.5"
                width="3.6"
                height="2.6"
                rx="0.7"
                fill="var(--shipmas-cord)"
                stroke="var(--shipmas-cream)"
                strokeOpacity="0.22"
                strokeWidth="0.45"
              />
              <path
                d="M0 2 C2.4 2 3.3 5 2.4 7.8 C1.7 9.6 -1.7 9.6 -2.4 7.8 C-3.3 5 -2.4 2 0 2 Z"
                fill={bulb.colorVar}
              />
              <ellipse
                cx="-0.7"
                cy="4.8"
                rx="0.65"
                ry="1.4"
                fill="var(--shipmas-cream)"
                opacity="0.52"
              />
            </g>
          </g>
        ))}

        {/* Subtle corner 4-point studio diamond stars (✦) */}
        <path
          d="M18 14 L19.2 17.6 L22.8 18.8 L19.2 20 L18 23.6 L16.8 20 L13.2 18.8 L16.8 17.6 Z"
          fill="var(--shipmas-gold)"
          opacity="0.38"
        />
        <path
          d="M1042 14 L1043.2 17.6 L1046.8 18.8 L1043.2 20 L1042 23.6 L1040.8 20 L1037.2 18.8 L1040.8 17.6 Z"
          fill="var(--shipmas-vermilion)"
          opacity="0.42"
        />
      </svg>

      {/* On-demand GPU snowfall burst across the message panel */}
      {snowActive && (
        <div
          key={snowBurstId}
          data-slot="shipmas-snow-burst"
          className="pointer-events-none absolute inset-0 overflow-hidden"
        >
          {SNOW_FLAKES.map((flake, index) => (
            <span
              key={index}
              className={shipmas.snowFlake}
              style={{
                left: `${flake.leftPct}%`,
                fontSize: `${flake.sizePx}px`,
                color: flake.gold ? "var(--shipmas-gold)" : "var(--shipmas-cream)",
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
}

const INVITE_FAIRY_BULBS: readonly FairyBulb[] = [
  { cx: 120, cy: 26, tilt: 12, colorVar: "var(--shipmas-bulb-amber)", glowId: "shipmas-inv-amber", label: "Amber" },
  { cx: 260, cy: 52, tilt: 8, colorVar: "var(--shipmas-bulb-teal)", glowId: "shipmas-inv-teal", label: "Teal" },
  { cx: 410, cy: 70, tilt: 4, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-inv-red", label: "Red" },
  { cx: 565, cy: 80, tilt: 1, colorVar: "var(--shipmas-bulb-warm)", glowId: "shipmas-inv-warm", label: "Warm" },
  { cx: 720, cy: 84, tilt: 0, colorVar: "var(--shipmas-bulb-pine)", glowId: "shipmas-inv-pine", label: "Pine" },
  { cx: 875, cy: 80, tilt: -1, colorVar: "var(--shipmas-bulb-red)", glowId: "shipmas-inv-red", label: "Red" },
  { cx: 1030, cy: 70, tilt: -4, colorVar: "var(--shipmas-bulb-amber)", glowId: "shipmas-inv-amber", label: "Amber" },
  { cx: 1180, cy: 52, tilt: -8, colorVar: "var(--shipmas-bulb-teal)", glowId: "shipmas-inv-teal", label: "Teal" },
  { cx: 1320, cy: 26, tilt: -12, colorVar: "var(--shipmas-bulb-warm)", glowId: "shipmas-inv-warm", label: "Warm" },
]

/**
 * Shipmas full-stage backdrop for `/c/invite/:token`:
 * - Vintage glowing Christmas fairy lights draped across the top of the viewport
 * - Centered warm tungsten sunburst rays radiating behind the invite card
 * - Subtle snowfall specks, 4-point studio diamond stars (✦), and marquee pin-lights
 */
export function ShipmasInviteBackdrop() {
  const cx = 720
  const cy = 440
  const rayRadius = 960
  const rayCount = 18
  const rays = Array.from({ length: rayCount }, (_, index) => {
    const midDeg = (360 * index) / rayCount
    const halfWidthDeg = 3.2
    const a1 = ((midDeg - halfWidthDeg) * Math.PI) / 180
    const a2 = ((midDeg + halfWidthDeg) * Math.PI) / 180
    const x1 = (cx + Math.cos(a1) * rayRadius).toFixed(1)
    const y1 = (cy + Math.sin(a1) * rayRadius).toFixed(1)
    const x2 = (cx + Math.cos(a2) * rayRadius).toFixed(1)
    const y2 = (cy + Math.sin(a2) * rayRadius).toFixed(1)
    return `${cx},${cy} ${x1},${y1} ${x2},${y2}`
  })

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="shipmas-invite"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1440 900"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id="shipmas-inv-stage-glow" cx="50%" cy="49%" r="44%">
            <stop offset="0%" stopColor="var(--shipmas-gold)" stopOpacity="0.16" />
            <stop offset="45%" stopColor="var(--muted-foreground)" stopOpacity="0.05" />
            <stop offset="100%" stopColor="var(--background)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-inv-rays" cx="50%" cy="49%" r="58%">
            <stop offset="0%" stopColor="var(--shipmas-cream)" stopOpacity="0.09" />
            <stop offset="55%" stopColor="var(--shipmas-gold)" stopOpacity="0.03" />
            <stop offset="100%" stopColor="var(--shipmas-gold)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-inv-amber" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0.62" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-amber)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-inv-red" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0.62" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-red)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-inv-teal" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0.58" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-teal)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-inv-warm" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0.58" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-warm)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="shipmas-inv-pine" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0.54" />
            <stop offset="48%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0.15" />
            <stop offset="100%" stopColor="var(--shipmas-bulb-pine)" stopOpacity="0" />
          </radialGradient>
        </defs>

        <rect x="0" y="0" width="1440" height="900" fill="url(#shipmas-inv-stage-glow)" />
        <g fill="url(#shipmas-inv-rays)">
          {rays.map((points, i) => (
            <polygon key={i} points={points} />
          ))}
        </g>

        {/* Draped vintage Christmas fairy lights across the top edge */}
        <path
          d="M-20 4 Q720 148 1460 4"
          stroke="var(--shipmas-cord)"
          strokeWidth="2.2"
          opacity="0.9"
        />
        {INVITE_FAIRY_BULBS.map((bulb, idx) => (
          <g key={idx} transform={`translate(${bulb.cx} ${bulb.cy}) rotate(${bulb.tilt})`}>
            <g
              className={shipmas.bulbTwinkle}
              style={bulbAnimationStyle("twinkle", idx, false)}
            >
              <circle cx="0" cy="10" r="34" fill={`url(#${bulb.glowId})`} />
              <rect
                x="-3.5"
                y="-1"
                width="7"
                height="5"
                rx="1.2"
                fill="var(--shipmas-cord)"
                stroke="var(--shipmas-cream)"
                strokeOpacity="0.24"
                strokeWidth="0.7"
              />
              <path
                d="M0 4 C5 4 6.6 10.5 5 15.6 C3.6 19.2 -3.6 19.2 -5 15.6 C-6.6 10.5 -5 4 0 4 Z"
                fill={bulb.colorVar}
              />
              <ellipse
                cx="-1.5"
                cy="9.8"
                rx="1.3"
                ry="3"
                fill="var(--shipmas-cream)"
                opacity="0.55"
              />
            </g>
          </g>
        ))}

        {/* Studio 4-point diamond stars (✦) */}
        <path
          d="M286 244 L289 253 L298 256 L289 259 L286 268 L283 259 L274 256 L283 253 Z"
          fill="var(--shipmas-vermilion)"
          opacity="0.55"
        />
        <path
          d="M1152 288 L1154.5 295.5 L1162 298 L1154.5 300.5 L1152 308 L1149.5 300.5 L1142 298 L1149.5 295.5 Z"
          fill="var(--shipmas-gold)"
          opacity="0.48"
        />
        <path
          d="M342 664 L344 670 L350 672 L344 674 L342 680 L340 674 L334 672 L340 670 Z"
          fill="var(--shipmas-teal)"
          opacity="0.42"
        />
        <path
          d="M1088 648 L1090 654 L1096 656 L1090 658 L1088 664 L1086 658 L1080 656 L1086 654 Z"
          fill="var(--shipmas-vermilion)"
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
          <rect key={x} x={x} y="2" width="4" height="4" fill="var(--shipmas-gold)" />
        ))}
      </svg>
    </div>
  )
}
