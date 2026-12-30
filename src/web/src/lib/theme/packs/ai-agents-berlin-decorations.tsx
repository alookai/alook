"use client"

import { memo } from "react"
import { ThemeSafeZoneBackdrop } from "./theme-backdrop-shell"

function BauhausSpectrumStops({ opacity = 1 }: { opacity?: number }) {
  return (
    <>
      <stop offset="0%" stopColor="var(--aab-spec-1)" stopOpacity={opacity} />
      <stop offset="38%" stopColor="var(--aab-spec-2)" stopOpacity={opacity} />
      <stop offset="50%" stopColor="var(--aab-spec-3)" stopOpacity={opacity} />
      <stop offset="71%" stopColor="var(--aab-spec-4)" stopOpacity={opacity} />
      <stop offset="100%" stopColor="var(--aab-spec-5)" stopOpacity={opacity} />
    </>
  )
}

export const AiAgentsBerlinSidebarBackdrop = memo(function AiAgentsBerlinSidebarBackdrop() {
  return (
    <ThemeSafeZoneBackdrop
      surface="sidebar"
      decoration="ai-agents-berlin-sidebar"
      idPrefix="aab-sb"
      backgroundViewBox="0 0 260 640"
      backgroundPreserveAspectRatio="xMidYMax slice"
      grid={{
        size: 26,
        stroke: "var(--aab-hairline)",
        strokeWidth: "0.75",
        mask: {
          kind: "linear",
          colorVar: "var(--aab-mask-white)",
          stops: [
            { offset: "0%", opacity: 0.1 },
            { offset: "55%", opacity: 0.45 },
            { offset: "100%", opacity: 0.92 },
          ],
        },
      }}
      motifViewBox="0 0 260 520"
      motifPreserveAspectRatio="xMidYMax slice"
    >
      {(id) => {
        const specId = id("spec")
        return (
          <>
            <defs>
              <linearGradient id={specId} x1="0%" y1="100%" x2="100%" y2="0%">
                <BauhausSpectrumStops opacity={0.28} />
              </linearGradient>
            </defs>

            <polygon points="-24,520 168,328 214,328 22,520" fill={`url(#${specId})`} />
            <polygon
              points="36,520 198,358 206,358 44,520"
              fill="var(--aab-cobalt)"
              fillOpacity="0.14"
            />

            <polygon
              points="16,462 98,462 88,480 6,480"
              fill="var(--aab-ribbon-fill)"
              fillOpacity="0.06"
              stroke="var(--aab-magenta)"
              strokeOpacity="0.22"
              strokeWidth="0.85"
            />
            <g stroke="var(--aab-cobalt)" strokeOpacity="0.24" strokeWidth="0.85">
              <path d="M16 424 H28 M22 418 V430" />
              <line x1="16" y1="496" x2="112" y2="496" strokeOpacity="0.18" />
            </g>
          </>
        )
      }}
    </ThemeSafeZoneBackdrop>
  )
})

export const AiAgentsBerlinConversationBackdrop = memo(function AiAgentsBerlinConversationBackdrop() {
  return (
    <ThemeSafeZoneBackdrop
      surface="conversation"
      decoration="ai-agents-berlin-conversation"
      idPrefix="aab-cv"
      backgroundViewBox="0 0 680 700"
      backgroundPreserveAspectRatio="xMaxYMid slice"
      extraBackgroundDefs={(id) => (
        <radialGradient id={id("glow")} cx="78%" cy="46%" r="48%">
          <stop offset="0%" stopColor="var(--aab-cobalt)" stopOpacity="0.06" />
          <stop offset="55%" stopColor="var(--aab-magenta)" stopOpacity="0.03" />
          <stop offset="100%" stopColor="var(--aab-ink)" stopOpacity="0" />
        </radialGradient>
      )}
      beforeGridRects={(id) => <rect x="0" y="0" width="680" height="700" fill={`url(#${id("glow")})`} />}
      grid={{
        size: 44,
        stroke: "var(--aab-hairline)",
        strokeWidth: "0.75",
        mask: {
          kind: "radial",
          colorVar: "var(--aab-mask-white)",
          cx: "72%",
          cy: "48%",
          r: "54%",
          stops: [
            { offset: "0%", opacity: 0.88 },
            { offset: "68%", opacity: 0.22 },
            { offset: "100%", opacity: 0 },
          ],
        },
      }}
      motifViewBox="0 0 680 560"
      motifPreserveAspectRatio="xMaxYMid meet"
    >
      {(id) => {
        const specId = id("spec")
        return (
          <>
            <defs>
              <linearGradient id={specId} x1="0%" y1="100%" x2="100%" y2="0%">
                <BauhausSpectrumStops opacity={0.14} />
              </linearGradient>
            </defs>

            <polygon points="348,560 680,228 680,312 432,560" fill={`url(#${specId})`} />
            <line
              x1="316"
              y1="560"
              x2="680"
              y2="196"
              stroke="var(--aab-cobalt)"
              strokeOpacity="0.16"
              strokeWidth="1"
            />

            <g transform="translate(396 232) rotate(-12)">
              <polygon
                points="16,0 248,0 232,46 0,46"
                fill="var(--aab-ribbon-fill)"
                fillOpacity="0.035"
                stroke="var(--aab-cobalt)"
                strokeOpacity="0.18"
                strokeWidth="0.9"
              />
              <polygon
                points="44,58 228,58 214,96 30,96"
                fill={`url(#${specId})`}
                stroke="var(--aab-magenta)"
                strokeOpacity="0.2"
                strokeWidth="0.9"
              />
              <polygon
                points="10,108 210,108 196,144 -4,144"
                fill="none"
                stroke="var(--aab-teal)"
                strokeOpacity="0.18"
                strokeWidth="0.85"
                strokeDasharray="4 4"
              />
              <text
                x="26"
                y="29"
                fill="var(--aab-ribbon-fill)"
                fillOpacity="0.14"
                fontFamily="var(--font-mono), ui-monospace, monospace"
                fontSize="12"
                fontWeight="700"
                letterSpacing="0.22em"
              >
                AI AGENTS
              </text>
              <text
                x="54"
                y="82"
                fill="var(--aab-cobalt)"
                fillOpacity="0.24"
                fontFamily="var(--font-mono), ui-monospace, monospace"
                fontSize="12"
                fontWeight="700"
                letterSpacing="0.26em"
              >
                BERLIN
              </text>
            </g>

            <g stroke="var(--aab-hairline)" strokeWidth="0.85">
              <line x1="636" y1="32" x2="636" y2="528" />
              {[72, 152, 232, 312, 392, 472].map((y) => (
                <line key={y} x1="630" y1={y} x2="642" y2={y} />
              ))}
              <path
                d="M604 32 H616 M610 26 V38 M604 528 H616 M610 522 V534"
                stroke="var(--aab-cobalt)"
                strokeOpacity="0.22"
              />
            </g>
          </>
        )
      }}
    </ThemeSafeZoneBackdrop>
  )
})

export const AiAgentsBerlinInviteBackdrop = memo(function AiAgentsBerlinInviteBackdrop() {
  return (
    <ThemeSafeZoneBackdrop
      surface="invite"
      decoration="ai-agents-berlin-invite"
      idPrefix="aab-inv"
      backgroundViewBox="0 0 1440 900"
      backgroundPreserveAspectRatio="xMidYMid slice"
      grid={{
        size: 48,
        stroke: "var(--aab-hairline)",
        strokeWidth: "0.9",
        mask: {
          kind: "radial",
          colorVar: "var(--aab-mask-white)",
          cx: "50%",
          cy: "48%",
          r: "58%",
          stops: [
            { offset: "0%", opacity: 0.86 },
            { offset: "72%", opacity: 0.24 },
            { offset: "100%", opacity: 0 },
          ],
        },
      }}
      motifViewBox="0 0 1440 900"
      motifPreserveAspectRatio="xMidYMid slice"
    >
      {(id) => {
        const specId = id("spec")
        const specBoldId = id("spec-bold")
        return (
          <>
            <defs>
              <linearGradient id={specId} x1="0%" y1="100%" x2="100%" y2="0%">
                <BauhausSpectrumStops opacity={0.22} />
              </linearGradient>
              <linearGradient id={specBoldId} x1="0%" y1="100%" x2="100%" y2="0%">
                <BauhausSpectrumStops opacity={0.34} />
              </linearGradient>
            </defs>

            <polygon points="-80,900 820,0 950,0 50,900" fill={`url(#${specId})`} />
            <polygon points="860,900 1440,320 1440,446 986,900" fill={`url(#${specBoldId})`} />

            <g transform="translate(88 140) rotate(-12)">
              <polygon
                points="18,0 286,0 268,54 0,54"
                fill="var(--aab-ribbon-fill)"
                fillOpacity="0.06"
                stroke="var(--aab-cobalt)"
                strokeOpacity="0.28"
                strokeWidth="1.1"
              />
              <polygon points="48,68 256,68 240,108 32,108" fill={`url(#${specBoldId})`} />
            </g>

            <g transform="translate(1040 618) rotate(-12)">
              <polygon
                points="18,0 280,0 262,50 0,50"
                fill="var(--aab-ribbon-fill)"
                fillOpacity="0.06"
                stroke="var(--aab-magenta)"
                strokeOpacity="0.28"
                strokeWidth="1.1"
              />
              <polygon
                points="44,62 240,62 224,96 28,96"
                fill="none"
                stroke="var(--aab-teal)"
                strokeOpacity="0.34"
                strokeWidth="1"
              />
            </g>

            <g stroke="var(--aab-cobalt)" strokeOpacity="0.22" strokeWidth="1">
              <rect x="32" y="32" width="1376" height="836" strokeOpacity="0.1" />
              <path
                d={
                  "M24 32 H40 M32 24 V40 M1400 32 H1416 M1408 24 V40 "
                  + "M24 868 H40 M32 860 V876 M1400 868 H1416 M1408 860 V876"
                }
              />
            </g>
          </>
        )
      }}
    </ThemeSafeZoneBackdrop>
  )
})
