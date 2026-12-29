"use client"

import { memo, useId } from "react"

function useSvgId(prefix: string) {
  const raw = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  return (name: string) => `${prefix}-${raw}-${name}`
}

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

/**
 * AI Agents Berlin sidebar backdrop (z-0, pointer-events: none):
 * - Swiss/Bauhaus hairline grid with soft fade mask
 * - Diagonal kinetic spectrum slash anchoring the lower-left corner
 * - Crisp registration hairlines and Bauhaus square index mark
 */
export const AiAgentsBerlinSidebarBackdrop = memo(function AiAgentsBerlinSidebarBackdrop() {
  const id = useSvgId("aab-sb")
  const specId = id("spec")
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="ai-agents-berlin-sidebar"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 260 640"
        preserveAspectRatio="xMidYMax slice"
        fill="none"
      >
        <defs>
          <linearGradient id={specId} x1="0%" y1="100%" x2="100%" y2="0%">
            <BauhausSpectrumStops opacity={0.28} />
          </linearGradient>
          <pattern id={gridId} width="26" height="26" patternUnits="userSpaceOnUse">
            <path d="M26 0H0V26" stroke="var(--aab-hairline)" strokeWidth="0.75" />
          </pattern>
          <linearGradient id={maskGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--aab-mask-white)" stopOpacity="0.1" />
            <stop offset="55%" stopColor="var(--aab-mask-white)" stopOpacity="0.45" />
            <stop offset="100%" stopColor="var(--aab-mask-white)" stopOpacity="0.92" />
          </linearGradient>
          <mask id={maskId}>
            <rect x="0" y="0" width="260" height="640" fill={`url(#${maskGradId})`} />
          </mask>
        </defs>

        <rect x="0" y="0" width="260" height="640" fill={`url(#${gridId})`} mask={`url(#${maskId})`} />

        {/* Bauhaus diagonal spectrum slash anchored bottom-left */}
        <polygon points="-24,640 168,448 214,448 22,640" fill={`url(#${specId})`} />
        <polygon
          points="36,640 198,478 206,478 44,640"
          fill="var(--aab-cobalt)"
          fillOpacity="0.14"
        />

        {/* Slanted parallelogram poster tag accent */}
        <polygon
          points="16,582 98,582 88,600 6,600"
          fill="var(--aab-ribbon-fill)"
          fillOpacity="0.06"
          stroke="var(--aab-magenta)"
          strokeOpacity="0.22"
          strokeWidth="0.85"
        />
        <g stroke="var(--aab-cobalt)" strokeOpacity="0.24" strokeWidth="0.85">
          <path d="M16 544 H28 M22 538 V550" />
          <line x1="16" y1="616" x2="112" y2="616" strokeOpacity="0.18" />
        </g>
      </svg>
    </div>
  )
})

/**
 * AI Agents Berlin conversation backdrop (z-0, pointer-events: none):
 * - Whisper-calm Bauhaus exhibition grid & registration hairlines
 * - Diagonal 5-stop spectrum slash + slanted parallelogram `AI [AGENTS] BERLIN` ribbon watermark
 * - Zero raw hex/rgba in JSX; zero city skylines.
 */
export const AiAgentsBerlinConversationBackdrop = memo(function AiAgentsBerlinConversationBackdrop() {
  const id = useSvgId("aab-cv")
  const specId = id("spec")
  const glowId = id("glow")
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="ai-agents-berlin-conversation"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 680 700"
        preserveAspectRatio="xMaxYMid slice"
        fill="none"
      >
        <defs>
          <linearGradient id={specId} x1="0%" y1="100%" x2="100%" y2="0%">
            <BauhausSpectrumStops opacity={0.14} />
          </linearGradient>
          <radialGradient id={glowId} cx="78%" cy="46%" r="48%">
            <stop offset="0%" stopColor="var(--aab-cobalt)" stopOpacity="0.06" />
            <stop offset="55%" stopColor="var(--aab-magenta)" stopOpacity="0.03" />
            <stop offset="100%" stopColor="var(--aab-ink)" stopOpacity="0" />
          </radialGradient>
          <pattern id={gridId} width="44" height="44" patternUnits="userSpaceOnUse">
            <path d="M44 0H0V44" stroke="var(--aab-hairline)" strokeWidth="0.75" />
          </pattern>
          <radialGradient id={maskGradId} cx="72%" cy="48%" r="54%">
            <stop offset="0%" stopColor="var(--aab-mask-white)" stopOpacity="0.88" />
            <stop offset="68%" stopColor="var(--aab-mask-white)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--aab-mask-white)" stopOpacity="0" />
          </radialGradient>
          <mask id={maskId}>
            <rect x="0" y="0" width="680" height="700" fill={`url(#${maskGradId})`} />
          </mask>
        </defs>

        <rect x="0" y="0" width="680" height="700" fill={`url(#${glowId})`} />
        <rect x="0" y="0" width="680" height="700" fill={`url(#${gridId})`} mask={`url(#${maskId})`} />

        {/* Bauhaus diagonal kinetic spectrum slash */}
        <polygon points="348,700 680,368 680,452 432,700" fill={`url(#${specId})`} />
        <line
          x1="316"
          y1="700"
          x2="680"
          y2="336"
          stroke="var(--aab-cobalt)"
          strokeOpacity="0.16"
          strokeWidth="1"
        />

        {/* Slanted parallelogram poster ribbon echoing og-home.jpg */}
        <g transform="translate(364 256) rotate(-12)">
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

        {/* Swiss registration hairlines & index ticks */}
        <g stroke="var(--aab-hairline)" strokeWidth="0.85">
          <line x1="636" y1="56" x2="636" y2="644" />
          {[96, 184, 272, 360, 448, 536, 624].map((y) => (
            <line key={y} x1="630" y1={y} x2="642" y2={y} />
          ))}
          <path
            d="M604 56 H616 M610 50 V62 M604 644 H616 M610 638 V650"
            stroke="var(--aab-cobalt)"
            strokeOpacity="0.22"
          />
        </g>
      </svg>
    </div>
  )
})

/**
 * AI Agents Berlin invite landing backdrop (z-0, pointer-events: none):
 * - Bold Bauhaus exhibition poster diagonal spectrum beam
 * - Slanted geometric parallelogram blocks + Swiss registration crosshairs
 */
export const AiAgentsBerlinInviteBackdrop = memo(function AiAgentsBerlinInviteBackdrop() {
  const id = useSvgId("aab-inv")
  const specId = id("spec")
  const specBoldId = id("spec-bold")
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="ai-agents-berlin-invite"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1440 900"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <linearGradient id={specId} x1="0%" y1="100%" x2="100%" y2="0%">
            <BauhausSpectrumStops opacity={0.22} />
          </linearGradient>
          <linearGradient id={specBoldId} x1="0%" y1="100%" x2="100%" y2="0%">
            <BauhausSpectrumStops opacity={0.34} />
          </linearGradient>
          <pattern id={gridId} width="48" height="48" patternUnits="userSpaceOnUse">
            <path d="M48 0H0V48" stroke="var(--aab-hairline)" strokeWidth="0.9" />
          </pattern>
          <radialGradient id={maskGradId} cx="50%" cy="48%" r="58%">
            <stop offset="0%" stopColor="var(--aab-mask-white)" stopOpacity="0.86" />
            <stop offset="72%" stopColor="var(--aab-mask-white)" stopOpacity="0.24" />
            <stop offset="100%" stopColor="var(--aab-mask-white)" stopOpacity="0" />
          </radialGradient>
          <mask id={maskId}>
            <rect x="0" y="0" width="1440" height="900" fill={`url(#${maskGradId})`} />
          </mask>
        </defs>

        <rect x="0" y="0" width="1440" height="900" fill={`url(#${gridId})`} mask={`url(#${maskId})`} />

        {/* Sweeping kinetic Bauhaus diagonal spectrum slashes */}
        <polygon points="-80,900 820,0 950,0 50,900" fill={`url(#${specId})`} />
        <polygon points="860,900 1440,320 1440,446 986,900" fill={`url(#${specBoldId})`} />

        {/* Flanking slanted parallelogram poster ribbons */}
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

        {/* Swiss poster frame & corner registration crosshairs */}
        <g stroke="var(--aab-cobalt)" strokeOpacity="0.22" strokeWidth="1">
          <rect x="32" y="32" width="1376" height="836" strokeOpacity="0.1" />
          <path
            d={
              "M24 32 H40 M32 24 V40 M1400 32 H1416 M1408 24 V40 "
              + "M24 868 H40 M32 860 V876 M1400 868 H1416 M1408 860 V876"
            }
          />
        </g>
      </svg>
    </div>
  )
})
