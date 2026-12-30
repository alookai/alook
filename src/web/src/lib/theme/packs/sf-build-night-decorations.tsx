"use client"

import { memo, useId } from "react"
import safeZone from "./theme-safe-zone.module.css"

function useSvgId(prefix: string) {
  const raw = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  return (name: string) => `${prefix}-${raw}-${name}`
}

/**
 * Official Runware 4-tile geometric mark (viewBox 0 0 512 512, exact paths from
 * website.runware.ai/favicon.svg). All colors tokenized via CSS variables.
 */
const RUNWARE_TILE_PATHS = [
  "M312.1,430h97.3c2.8,0,4.5-2.9,3.2-5.4l-49.2-92.7c-.6-1.2-1.9-1.9-3.2-1.9"
    + "h-97.1c-2.8,0-4.6,3-3.3,5.5l49.2,92.6c.6,1.2,1.8,1.9,3.1,1.9Z",
  "M79.4,215.5l49.2,92.6c.6,1.2,1.9,1.9,3.2,1.9h97.1c2.8,0,4.6-3,3.3-5.5"
    + "l-49.2-92.6c-.6-1.2-1.8-1.9-3.1-1.9h-97.1c-2.8,0-4.6,3-3.3,5.5Z",
  "M363.3,308.1l49.2-92.7c1.3-2.4-.5-5.4-3.2-5.4h-97.2c-1.3,0-2.6.7-3.2,1.9"
    + "l-49.2,92.7c-1.3,2.4.5,5.4,3.2,5.4h97.2c1.3,0,2.6-.7,3.2-1.9Z",
  "M412.3,184.5l-48.5-92.6c-.6-1.2-1.9-1.9-3.2-1.9h-218.2c-2.7,0-4.4,3-3.1,5.5"
    + "l48.5,92.6c.6,1.2,1.9,1.9,3.2,1.9h218.2c2.7,0,4.4-3,3.1-5.5Z",
] as const

function RunwareFourTileMark({
  transform,
  fillOpacity = 0.08,
  strokeOpacity = 0.24,
  strokeWidth = 6,
}: {
  transform?: string
  fillOpacity?: number
  strokeOpacity?: number
  strokeWidth?: number
}) {
  return (
    <g
      transform={transform}
      fill="var(--sfbn-lime)"
      fillOpacity={fillOpacity}
      stroke="var(--sfbn-lime)"
      strokeOpacity={strokeOpacity}
      strokeWidth={strokeWidth}
      strokeLinejoin="round"
    >
      {RUNWARE_TILE_PATHS.map((d, idx) => (
        <path key={idx} d={d} />
      ))}
    </g>
  )
}

/**
 * Founder Social Club brutalist monochrome double-framed stamp geometry.
 */
function FscDoubleFrameStamp({
  transform,
  strokeOpacity = 0.26,
}: {
  transform?: string
  strokeOpacity?: number
}) {
  return (
    <g transform={transform}>
      <rect
        x="0"
        y="0"
        width="88"
        height="88"
        fill="var(--sfbn-frame)"
        fillOpacity="0.04"
        stroke="var(--sfbn-frame)"
        strokeOpacity={strokeOpacity}
        strokeWidth="1.4"
      />
      <rect
        x="7"
        y="7"
        width="74"
        height="74"
        fill="none"
        stroke="var(--sfbn-frame)"
        strokeOpacity={strokeOpacity * 0.72}
        strokeWidth="0.9"
      />
      <text
        x="44"
        y="50"
        textAnchor="middle"
        fill="var(--sfbn-frame)"
        fillOpacity={strokeOpacity * 1.1}
        fontFamily="var(--font-mono), ui-monospace, monospace"
        fontSize="20"
        fontWeight="800"
        letterSpacing="0.14em"
      >
        FSC
      </text>
    </g>
  )
}

/**
 * SF Build Night sidebar backdrop (z-0, pointer-events: none):
 * - Modular GPU-lab grid + acid-lime hardware-LED hairline edge
 * - Whisper-subtle official Runware 4-tile geometric mark in lower-left corner
 */
export const SfBuildNightSidebarBackdrop = memo(function SfBuildNightSidebarBackdrop() {
  const id = useSvgId("sfbn-sb")
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")
  const ledGradId = id("led-grad")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="sf-build-night-sidebar"
      className={safeZone.sidebarHost}
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 260 640"
        preserveAspectRatio="xMidYMax slice"
        fill="none"
      >
        <defs>
          <pattern id={gridId} width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M24 0H0V24" stroke="var(--sfbn-grid-line)" strokeWidth="0.75" />
          </pattern>
          <linearGradient id={maskGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.12" />
            <stop offset="56%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.46" />
            <stop offset="100%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.92" />
          </linearGradient>
          <mask id={maskId}>
            <rect x="0" y="0" width="260" height="640" fill={`url(#${maskGradId})`} />
          </mask>
        </defs>

        <rect x="0" y="0" width="260" height="640" fill={`url(#${gridId})`} mask={`url(#${maskId})`} />
      </svg>

      <div className={safeZone.sidebarSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.sidebarMotif}>
          <svg
            className="absolute inset-0 h-full w-full"
            viewBox="0 0 260 520"
            preserveAspectRatio="xMidYMax slice"
            fill="none"
          >
            <defs>
              <linearGradient id={ledGradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--sfbn-lime-led)" stopOpacity="0" />
                <stop offset="55%" stopColor="var(--sfbn-lime-led)" stopOpacity="0.55" />
                <stop offset="100%" stopColor="var(--sfbn-lime-led)" stopOpacity="0.12" />
              </linearGradient>
            </defs>

            {/* Hardware-LED acid-lime accent rail along outer left edge */}
            <rect x="0" y="240" width="3" height="240" fill={`url(#${ledGradId})`} />

            {/* Official Runware 4-tile geometric mark anchored bottom-left above UserBar */}
            <RunwareFourTileMark
              transform="translate(12 348) scale(0.32)"
              fillOpacity={0.09}
              strokeOpacity={0.28}
              strokeWidth={7}
            />

            {/* Modular crop crosshair */}
            <g stroke="var(--sfbn-frame)" strokeOpacity="0.2" strokeWidth="0.85">
              <path d="M226 484 H242 M234 476 V492" />
            </g>
          </svg>
        </div>
      </div>
    </div>
  )
})

/**
 * SF Build Night conversation backdrop (z-0, pointer-events: none):
 * - Whisper-subtle Runware 4-tile geometric GPU matrix watermark
 * - Modular crop/registration crosshairs & acid-lime telemetry bar
 * - Zero raw hex/rgba in JSX; zero city skylines.
 */
export const SfBuildNightConversationBackdrop = memo(function SfBuildNightConversationBackdrop() {
  const id = useSvgId("sfbn-cv")
  const glowId = id("glow")
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="sf-build-night-conversation"
      className={safeZone.conversationHost}
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 680 700"
        preserveAspectRatio="xMaxYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={glowId} cx="76%" cy="46%" r="48%">
            <stop offset="0%" stopColor="var(--sfbn-lime)" stopOpacity="0.065" />
            <stop offset="65%" stopColor="var(--sfbn-lime)" stopOpacity="0.02" />
            <stop offset="100%" stopColor="var(--sfbn-ink)" stopOpacity="0" />
          </radialGradient>
          <pattern id={gridId} width="36" height="36" patternUnits="userSpaceOnUse">
            <path d="M36 0H0V36" stroke="var(--sfbn-grid-line)" strokeWidth="0.75" />
          </pattern>
          <radialGradient id={maskGradId} cx="74%" cy="48%" r="54%">
            <stop offset="0%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.88" />
            <stop offset="70%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--sfbn-mask-white)" stopOpacity="0" />
          </radialGradient>
          <mask id={maskId}>
            <rect x="0" y="0" width="680" height="700" fill={`url(#${maskGradId})`} />
          </mask>
        </defs>

        <rect x="0" y="0" width="680" height="700" fill={`url(#${glowId})`} />
        <rect x="0" y="0" width="680" height="700" fill={`url(#${gridId})`} mask={`url(#${maskId})`} />
      </svg>

      <div className={safeZone.convSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.convMotif}>
          <svg
            className="absolute inset-0 h-full w-full"
            viewBox="0 0 680 560"
            preserveAspectRatio="xMaxYMid meet"
            fill="none"
          >
            {/* Hero Runware 4-tile geometric GPU matrix watermark */}
            <RunwareFourTileMark
              transform="translate(332 108) scale(0.56)"
              fillOpacity={0.06}
              strokeOpacity={0.22}
              strokeWidth={5.5}
            />

            {/* Modular crop & registration crosshairs + telemetry footer */}
            <g stroke="var(--sfbn-frame)" strokeOpacity="0.16" strokeWidth="0.85">
              <path d="M336 98 H350 M343 91 V105 M612 398 H626 M619 391 V405" />
              <line x1="392" y1="437" x2="620" y2="437" strokeOpacity="0.14" />
            </g>
            <rect x="340" y="435" width="44" height="3.5" fill="var(--sfbn-lime-led)" fillOpacity="0.52" />
            <text
              x="340"
              y="455"
              fill="var(--sfbn-frame)"
              fillOpacity="0.28"
              fontFamily="var(--font-mono), ui-monospace, monospace"
              fontSize="8.5"
              letterSpacing="0.14em"
            >
              SF BUILD NIGHT · GPU STUDIO
            </text>
          </svg>
        </div>
      </div>
    </div>
  )
})

/**
 * SF Build Night invite landing backdrop (z-0, pointer-events: none):
 * - Brutalist FSC monochrome double-frame corner geometry & stamp
 * - Flanking official Runware 4-tile marks & acid-lime hardware-LED rails
 */
export const SfBuildNightInviteBackdrop = memo(function SfBuildNightInviteBackdrop() {
  const id = useSvgId("sfbn-inv")
  const glowId = id("glow")
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="sf-build-night-invite"
      className={safeZone.inviteHost}
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1440 900"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={glowId} cx="50%" cy="44%" r="52%">
            <stop offset="0%" stopColor="var(--sfbn-lime)" stopOpacity="0.14" />
            <stop offset="56%" stopColor="var(--sfbn-lime)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--sfbn-ink)" stopOpacity="0" />
          </radialGradient>
          <pattern id={gridId} width="44" height="44" patternUnits="userSpaceOnUse">
            <path d="M44 0H0V44" stroke="var(--sfbn-grid-line)" strokeWidth="0.9" />
          </pattern>
          <radialGradient id={maskGradId} cx="50%" cy="46%" r="58%">
            <stop offset="0%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.88" />
            <stop offset="70%" stopColor="var(--sfbn-mask-white)" stopOpacity="0.24" />
            <stop offset="100%" stopColor="var(--sfbn-mask-white)" stopOpacity="0" />
          </radialGradient>
          <mask id={maskId}>
            <rect x="0" y="0" width="1440" height="900" fill={`url(#${maskGradId})`} />
          </mask>
        </defs>

        <rect x="0" y="0" width="1440" height="900" fill={`url(#${glowId})`} />
        <rect x="0" y="0" width="1440" height="900" fill={`url(#${gridId})`} mask={`url(#${maskId})`} />
      </svg>

      <div className={safeZone.inviteSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.inviteMotif}>
          <svg
            className="absolute inset-0 h-full w-full"
            viewBox="0 0 1440 900"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
          >
            {/* Brutalist FSC double-frame perimeter */}
            <g stroke="var(--sfbn-frame)" strokeOpacity="0.16" strokeWidth="1.2">
              <rect x="28" y="28" width="1384" height="844" />
              <rect x="38" y="38" width="1364" height="824" strokeOpacity="0.1" />
            </g>

            {/* Acid-lime hardware-LED accent rails */}
            <rect x="28" y="240" width="4" height="420" fill="var(--sfbn-lime-led)" fillOpacity="0.65" />
            <rect x="1408" y="240" width="4" height="420" fill="var(--sfbn-lime-led)" fillOpacity="0.65" />

            {/* Official FSC monochrome double-framed stamp + flanking Runware 4-tile marks */}
            <FscDoubleFrameStamp transform="translate(86 84)" strokeOpacity={0.3} />
            <RunwareFourTileMark
              transform="translate(1036 112) scale(0.58)"
              fillOpacity={0.11}
              strokeOpacity={0.34}
              strokeWidth={5.5}
            />
            <RunwareFourTileMark
              transform="translate(84 534) scale(0.5)"
              fillOpacity={0.08}
              strokeOpacity={0.26}
              strokeWidth={6}
            />
            <FscDoubleFrameStamp transform="translate(1266 728)" strokeOpacity={0.24} />
          </svg>
        </div>
      </div>
    </div>
  )
})
