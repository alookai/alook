"use client"

import { memo } from "react"
import { ThemeSafeZoneBackdrop } from "./theme-backdrop-shell"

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

export const SfBuildNightSidebarBackdrop = memo(function SfBuildNightSidebarBackdrop() {
  return (
    <ThemeSafeZoneBackdrop
      surface="sidebar"
      decoration="sf-build-night-sidebar"
      idPrefix="sfbn-sb"
      backgroundViewBox="0 0 260 640"
      backgroundPreserveAspectRatio="xMidYMax slice"
      grid={{
        size: 24,
        stroke: "var(--sfbn-grid-line)",
        strokeWidth: "0.75",
        mask: {
          kind: "linear",
          colorVar: "var(--sfbn-mask-white)",
          stops: [
            { offset: "0%", opacity: 0.12 },
            { offset: "56%", opacity: 0.46 },
            { offset: "100%", opacity: 0.92 },
          ],
        },
      }}
      motifViewBox="0 0 260 520"
      motifPreserveAspectRatio="xMidYMax slice"
    >
      {(id) => {
        const ledGradId = id("led-grad")
        return (
          <>
            <defs>
              <linearGradient id={ledGradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--sfbn-lime-led)" stopOpacity="0" />
                <stop offset="55%" stopColor="var(--sfbn-lime-led)" stopOpacity="0.55" />
                <stop offset="100%" stopColor="var(--sfbn-lime-led)" stopOpacity="0.12" />
              </linearGradient>
            </defs>

            <rect x="0" y="240" width="3" height="240" fill={`url(#${ledGradId})`} />

            <RunwareFourTileMark
              transform="translate(12 348) scale(0.32)"
              fillOpacity={0.09}
              strokeOpacity={0.28}
              strokeWidth={7}
            />

            <g stroke="var(--sfbn-frame)" strokeOpacity="0.2" strokeWidth="0.85">
              <path d="M226 484 H242 M234 476 V492" />
            </g>
          </>
        )
      }}
    </ThemeSafeZoneBackdrop>
  )
})

export const SfBuildNightConversationBackdrop = memo(function SfBuildNightConversationBackdrop() {
  return (
    <ThemeSafeZoneBackdrop
      surface="conversation"
      decoration="sf-build-night-conversation"
      idPrefix="sfbn-cv"
      backgroundViewBox="0 0 680 700"
      backgroundPreserveAspectRatio="xMaxYMid slice"
      extraBackgroundDefs={(id) => (
        <radialGradient id={id("glow")} cx="76%" cy="46%" r="48%">
          <stop offset="0%" stopColor="var(--sfbn-lime)" stopOpacity="0.065" />
          <stop offset="65%" stopColor="var(--sfbn-lime)" stopOpacity="0.02" />
          <stop offset="100%" stopColor="var(--sfbn-ink)" stopOpacity="0" />
        </radialGradient>
      )}
      beforeGridRects={(id) => <rect x="0" y="0" width="680" height="700" fill={`url(#${id("glow")})`} />}
      grid={{
        size: 36,
        stroke: "var(--sfbn-grid-line)",
        strokeWidth: "0.75",
        mask: {
          kind: "radial",
          colorVar: "var(--sfbn-mask-white)",
          cx: "74%",
          cy: "48%",
          r: "54%",
          stops: [
            { offset: "0%", opacity: 0.88 },
            { offset: "70%", opacity: 0.22 },
            { offset: "100%", opacity: 0 },
          ],
        },
      }}
      motifViewBox="0 0 680 560"
      motifPreserveAspectRatio="xMaxYMid meet"
    >
      <RunwareFourTileMark
        transform="translate(332 108) scale(0.56)"
        fillOpacity={0.06}
        strokeOpacity={0.22}
        strokeWidth={5.5}
      />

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
    </ThemeSafeZoneBackdrop>
  )
})

export const SfBuildNightInviteBackdrop = memo(function SfBuildNightInviteBackdrop() {
  return (
    <ThemeSafeZoneBackdrop
      surface="invite"
      decoration="sf-build-night-invite"
      idPrefix="sfbn-inv"
      backgroundViewBox="0 0 1440 900"
      backgroundPreserveAspectRatio="xMidYMid slice"
      extraBackgroundDefs={(id) => (
        <radialGradient id={id("glow")} cx="50%" cy="44%" r="52%">
          <stop offset="0%" stopColor="var(--sfbn-lime)" stopOpacity="0.14" />
          <stop offset="56%" stopColor="var(--sfbn-lime)" stopOpacity="0.04" />
          <stop offset="100%" stopColor="var(--sfbn-ink)" stopOpacity="0" />
        </radialGradient>
      )}
      beforeGridRects={(id) => <rect x="0" y="0" width="1440" height="900" fill={`url(#${id("glow")})`} />}
      grid={{
        size: 44,
        stroke: "var(--sfbn-grid-line)",
        strokeWidth: "0.9",
        mask: {
          kind: "radial",
          colorVar: "var(--sfbn-mask-white)",
          cx: "50%",
          cy: "46%",
          r: "58%",
          stops: [
            { offset: "0%", opacity: 0.88 },
            { offset: "70%", opacity: 0.24 },
            { offset: "100%", opacity: 0 },
          ],
        },
      }}
      motifViewBox="0 0 1440 900"
      motifPreserveAspectRatio="xMidYMid slice"
    >
      <g stroke="var(--sfbn-frame)" strokeOpacity="0.16" strokeWidth="1.2">
        <rect x="28" y="28" width="1384" height="844" />
        <rect x="38" y="38" width="1364" height="824" strokeOpacity="0.1" />
      </g>

      <rect x="28" y="240" width="4" height="420" fill="var(--sfbn-lime-led)" fillOpacity="0.65" />
      <rect x="1408" y="240" width="4" height="420" fill="var(--sfbn-lime-led)" fillOpacity="0.65" />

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
    </ThemeSafeZoneBackdrop>
  )
})
