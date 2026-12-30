"use client"

import { memo, useId } from "react"
import safeZone from "./theme-safe-zone.module.css"

function useSvgId(prefix: string) {
  const raw = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  return (name: string) => `${prefix}-${raw}-${name}`
}

/**
 * Shared architectural & structural-engineering drafting blueprint of Singapore Marina Bay:
 * - ArtScience Museum geometric lotus petals with radial compass arc (left)
 * - Marina Bay Sands 3 canted towers with structural axis centerlines + SkyPark cantilever dimension bracket (center)
 * - Gardens by the Bay Supertrees with structural lattice bracing & aerial Skyway catenary (right)
 * - Calibrated drafting-board waterline scale ruler + whisper micro-annotations
 * All colors strictly tokenized via CSS variables (zero raw hex/rgba in JSX).
 */
function MarinaBaySkylineGroup({
  transform,
  strokeOpacity = 0.24,
  accentOpacity = 0.32,
  fillOpacity = 0.055,
  showAnnotations = true,
}: {
  transform?: string
  strokeOpacity?: number
  accentOpacity?: number
  fillOpacity?: number
  showAnnotations?: boolean
}) {
  const scaleTicks = [
    12, 24, 36, 48, 60, 72, 84, 96, 108, 120, 132, 144, 156, 168, 180, 192,
    204, 216, 228, 240, 252, 264, 276, 288, 300, 312, 324, 336, 348, 360, 372,
    384, 396, 408, 420, 432, 444, 456,
  ]

  return (
    <g transform={transform} strokeLinecap="round" strokeLinejoin="round">
      {/* ArtScience Museum — geometric lotus petals + radial compass construction arc */}
      <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity} strokeWidth="1.05" fill="var(--ab-blue)" fillOpacity={fillOpacity}>
        <path d="M22 146 L8 118 L34 128 Z" />
        <path d="M34 146 L26 106 L52 122 Z" />
        <path d="M48 146 L52 98 L68 122 Z" />
        <path d="M62 146 L76 108 L78 130 Z" />
        <path d="M74 146 L94 120 L84 146 Z" />
        <line x1="16" y1="146" x2="90" y2="146" strokeOpacity={accentOpacity} />
        {/* Compass sweep arc & radial drafting guide */}
        <path d="M6 112 A48 48 0 0 1 96 114" fill="none" stroke="var(--ab-blue)" strokeOpacity={strokeOpacity * 0.85} strokeWidth="0.75" strokeDasharray="2 4" />
        <line x1="51" y1="146" x2="51" y2="88" strokeOpacity={strokeOpacity * 0.55} strokeWidth="0.7" strokeDasharray="3 3" />
        <circle cx="51" cy="98" r="2" fill="none" stroke="var(--ab-blue)" strokeOpacity={accentOpacity * 0.85} strokeWidth="0.75" />
      </g>

      {/* Marina Bay Sands — 3 paired canted towers + structural centerlines + cantilevered SkyPark */}
      <g stroke="var(--ab-blue)" strokeOpacity={accentOpacity} strokeWidth="1.1">
        {/* Canted structural axis projection lines */}
        <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.65} strokeWidth="0.7" strokeDasharray="3 4">
          <line x1="148" y1="158" x2="158" y2="22" />
          <line x1="212" y1="158" x2="220" y2="22" />
          <line x1="274" y1="158" x2="282" y2="22" />
        </g>

        {/* Tower 1 (left) */}
        <path d="M132 146 L142 54 L154 54 L152 146" fill="var(--ab-blue)" fillOpacity={fillOpacity} />
        <path d="M156 146 L160 54 L172 54 L176 146" fill="var(--ab-blue)" fillOpacity={fillOpacity} />
        <line x1="140" y1="84" x2="173" y2="84" strokeOpacity={strokeOpacity * 0.7} strokeWidth="0.75" />
        <line x1="137" y1="114" x2="175" y2="114" strokeOpacity={strokeOpacity * 0.7} strokeWidth="0.75" />

        {/* Tower 2 (center) */}
        <path d="M196 146 L204 54 L216 54 L214 146" fill="var(--ab-blue)" fillOpacity={fillOpacity} />
        <path d="M218 146 L222 54 L234 54 L238 146" fill="var(--ab-blue)" fillOpacity={fillOpacity} />
        <line x1="202" y1="84" x2="235" y2="84" strokeOpacity={strokeOpacity * 0.7} strokeWidth="0.75" />
        <line x1="199" y1="114" x2="237" y2="114" strokeOpacity={strokeOpacity * 0.7} strokeWidth="0.75" />

        {/* Tower 3 (right) */}
        <path d="M258 146 L266 54 L278 54 L276 146" fill="var(--ab-blue)" fillOpacity={fillOpacity} />
        <path d="M280 146 L284 54 L296 54 L300 146" fill="var(--ab-blue)" fillOpacity={fillOpacity} />
        <line x1="264" y1="84" x2="297" y2="84" strokeOpacity={strokeOpacity * 0.7} strokeWidth="0.75" />
        <line x1="261" y1="114" x2="299" y2="114" strokeOpacity={strokeOpacity * 0.7} strokeWidth="0.75" />

        {/* Cantilevered SkyPark hull overhanging left */}
        <path
          d="M96 44 Q146 39 224 41 Q290 42 324 46 L318 55 L118 55 Q104 54 96 44 Z"
          fill="var(--ab-blue-soft)"
          fillOpacity={fillOpacity * 1.4}
          stroke="var(--ab-blue-soft)"
          strokeOpacity={accentOpacity * 1.15}
          strokeWidth="1.2"
        />
        <line x1="118" y1="49" x2="316" y2="50" stroke="var(--primary)" strokeOpacity={strokeOpacity * 0.8} strokeWidth="0.75" />

        {/* SkyPark engineering cantilever dimension callout bar */}
        <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.95} strokeWidth="0.75">
          <line x1="96" y1="42" x2="96" y2="20" strokeDasharray="2 2" />
          <line x1="324" y1="44" x2="324" y2="20" strokeDasharray="2 2" />
          <line x1="96" y1="24" x2="324" y2="24" />
          {/* Left & right hairline arrowheads */}
          <path d="M101 21.5 L96 24 L101 26.5 M319 21.5 L324 24 L319 26.5" fill="none" />
          {/* Cantilever overhang witness tick */}
          <line x1="138" y1="36" x2="138" y2="21" strokeDasharray="2 2" strokeOpacity={strokeOpacity * 0.75} />
        </g>

        {/* Left elevation height ruler */}
        <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.75} strokeWidth="0.7">
          <line x1="112" y1="54" x2="112" y2="146" />
          <line x1="108" y1="54" x2="116" y2="54" />
          <line x1="109" y1="84" x2="115" y2="84" />
          <line x1="109" y1="114" x2="115" y2="114" />
          <line x1="108" y1="146" x2="116" y2="146" />
        </g>
      </g>

      {/* Gardens by the Bay — Supertrees + lattice bracing + compass canopy arc */}
      <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity} strokeWidth="1">
        {/* Tall Supertree */}
        <path d="M362 146 Q369 108 369 78 Q364 62 344 54 Q374 60 404 54 Q384 62 379 78 Q379 108 386 146" fill="var(--ab-blue)" fillOpacity={fillOpacity * 0.8} />
        <line x1="354" y1="56" x2="374" y2="74" strokeOpacity={strokeOpacity * 0.8} />
        <line x1="394" y1="56" x2="374" y2="74" strokeOpacity={strokeOpacity * 0.8} />
        <line x1="374" y1="42" x2="374" y2="146" strokeOpacity={strokeOpacity * 0.6} strokeWidth="0.7" strokeDasharray="3 3" />
        {/* Structural diagonal lattice X-bracing */}
        <path d="M368 88 L380 104 M380 88 L368 104 M366 112 L382 132 M382 112 L366 132" strokeOpacity={strokeOpacity * 0.65} strokeWidth="0.7" />
        {/* Canopy radius construction arc */}
        <path d="M342 52 A34 20 0 0 1 406 52" fill="none" stroke="var(--ab-blue)" strokeOpacity={strokeOpacity * 0.8} strokeWidth="0.75" strokeDasharray="2 3" />

        {/* Secondary Supertree */}
        <path d="M424 146 Q429 116 429 94 Q425 82 411 76 Q433 80 455 76 Q441 82 437 94 Q437 116 442 146" fill="var(--ab-blue)" fillOpacity={fillOpacity * 0.7} />
        <line x1="433" y1="68" x2="433" y2="146" strokeOpacity={strokeOpacity * 0.55} strokeWidth="0.7" strokeDasharray="3 3" />

        {/* OCBC Skyway catenary arc */}
        <path d="M379 98 Q404 108 429 106" stroke="var(--ab-blue)" strokeOpacity={accentOpacity} strokeWidth="0.95" strokeDasharray="3 3" />
      </g>

      {/* Marina Bay waterline datum + calibrated drafting scale ruler ticks */}
      <line x1="0" y1="146" x2="472" y2="146" stroke="var(--ab-blue)" strokeOpacity={accentOpacity * 0.95} strokeWidth="0.95" />
      <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.75} strokeWidth="0.75">
        {scaleTicks.map((x, idx) => (
          <line key={x} x1={x} y1="146" x2={x} y2={idx % 4 === 0 ? "152" : "149"} />
        ))}
      </g>
      <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.5} strokeWidth="0.75">
        <line x1="126" y1="158" x2="296" y2="158" />
        <line x1="352" y1="158" x2="442" y2="158" />
      </g>

      {/* Whisper-quiet technical blueprint micro-annotations */}
      {showAnnotations && (
        <g
          fill="var(--ab-blue-soft)"
          fillOpacity={Math.min(0.46, accentOpacity * 1.25)}
          fontFamily="var(--font-mono), ui-monospace, monospace"
          fontSize="7.5"
          letterSpacing="0.1em"
        >
          <text x="176" y="18">340M · SEC A-A</text>
          <text x="38" y="83">R·24</text>
          <text x="356" y="38">Ø·50</text>
          <text x="8" y="164">SG · 1.28°N 103.86°E</text>
          <text x="418" y="164">REV 01</text>
        </g>
      )}
    </g>
  )
}

/**
 * Shared AI Builders industrial CAD / blueprint sketch of the geometric logo (▲ |):
 * - Compass construction circle, 60° apex angle arc, fillet corner radius callout (R·18)
 * - Dashed projection lines extending from triangle slopes and monolith bar edges
 * - Hairline dimension span brackets with arrowheads, crosshairs (+), and micro-labels
 */
function AiGeometricMarkGroup({
  transform,
  strokeOpacity = 0.24,
  fillOpacity = 0.055,
  showAnnotations = true,
}: {
  transform?: string
  strokeOpacity?: number
  fillOpacity?: number
  showAnnotations?: boolean
}) {
  return (
    <g transform={transform}>
      {/* Compass construction circle & inner concentric guide */}
      <circle
        cx="60"
        cy="60"
        r="74"
        fill="none"
        stroke="var(--ab-blue)"
        strokeOpacity={strokeOpacity * 0.55}
        strokeWidth="0.75"
        strokeDasharray="3 5"
      />
      <circle
        cx="50"
        cy="66"
        r="38"
        fill="none"
        stroke="var(--ab-blue-soft)"
        strokeOpacity={strokeOpacity * 0.45}
        strokeWidth="0.7"
        strokeDasharray="2 4"
      />

      {/* Outer rounded square housing */}
      <rect
        x="0"
        y="0"
        width="120"
        height="120"
        rx="18"
        stroke="var(--ab-blue-soft)"
        strokeOpacity={strokeOpacity * 0.9}
        strokeWidth="1"
        fill="var(--ab-blue)"
        fillOpacity={fillOpacity * 0.45}
      />

      {/* Top-left corner fillet radius construction circle (R·18) */}
      <circle cx="18" cy="18" r="18" fill="none" stroke="var(--ab-blue)" strokeOpacity={strokeOpacity * 0.65} strokeWidth="0.7" strokeDasharray="2 3" />
      <line x1="18" y1="18" x2="5" y2="5" stroke="var(--ab-blue)" strokeOpacity={strokeOpacity * 0.85} strokeWidth="0.75" />

      {/* Extended dashed construction & projection lines */}
      <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.55} strokeWidth="0.7" strokeDasharray="3 4">
        <line x1="-26" y1="94" x2="146" y2="94" />
        <line x1="-18" y1="28" x2="146" y2="28" />
        <line x1="50" y1="-24" x2="50" y2="142" />
        <line x1="91.5" y1="-16" x2="91.5" y2="136" />
        {/* Triangle slope projection extensions */}
        <line x1="10" y1="122" x2="62" y2="0" />
        <line x1="88" y1="122" x2="38" y2="0" />
      </g>

      {/* Iconic triangle-A + vertical monolith bar-I */}
      <polygon
        points="22,94 50,28 76,94"
        fill="var(--ab-blue)"
        fillOpacity={fillOpacity * 1.85}
        stroke="var(--ab-blue)"
        strokeOpacity={strokeOpacity * 1.3}
        strokeWidth="1.25"
      />
      <rect
        x="84"
        y="28"
        width="15"
        height="66"
        rx="2"
        fill="var(--primary)"
        fillOpacity={fillOpacity * 1.35}
        stroke="var(--ab-blue-soft)"
        strokeOpacity={strokeOpacity * 1.2}
        strokeWidth="1.15"
      />

      {/* 60° apex angle callout arc */}
      <path d="M41 49 A22 22 0 0 0 59 49" fill="none" stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 1.15} strokeWidth="0.85" />

      {/* Top width dimension bracket (120) & right height dimension bracket (66) */}
      <g stroke="var(--ab-blue-soft)" strokeOpacity={strokeOpacity * 0.9} strokeWidth="0.75">
        <line x1="0" y1="-12" x2="120" y2="-12" />
        <line x1="0" y1="-16" x2="0" y2="-4" />
        <line x1="120" y1="-16" x2="120" y2="-4" />
        <path d="M5 -14.5 L0 -12 L5 -9.5 M115 -14.5 L120 -12 L115 -9.5" fill="none" />

        <line x1="134" y1="28" x2="134" y2="94" />
        <line x1="128" y1="28" x2="138" y2="28" />
        <line x1="128" y1="94" x2="138" y2="94" />
        <path d="M131.5 33 L134 28 L136.5 33 M131.5 89 L134 94 L136.5 89" fill="none" />
      </g>

      {/* Precision registration crosshairs (+) at vertices & corners */}
      <g stroke="var(--ab-blue)" strokeOpacity={strokeOpacity * 1.1} strokeWidth="0.9">
        <path d="M-9 0 H-3 M0 -9 V-3 M123 0 H129 M120 -9 V-3 M-9 120 H-3 M0 123 V129 M123 120 H129 M120 123 V129" />
        <path d="M46 28 H54 M50 24 V32 M18 14 V22 M14 18 H22" />
      </g>

      {showAnnotations && (
        <g
          fill="var(--ab-blue-soft)"
          fillOpacity={Math.min(0.46, strokeOpacity * 1.5)}
          fontFamily="var(--font-mono), ui-monospace, monospace"
          fontSize="7.5"
          letterSpacing="0.08em"
        >
          <text x="48" y="-16">120.0</text>
          <text x="139" y="64">66</text>
          <text x="-20" y="6">R·18</text>
          <text x="43" y="62">60°</text>
        </g>
      )}
    </g>
  )
}

/**
 * AI Builders channel-panel backdrop (z-0, pointer-events: none):
 * - Top cobalt hairline rule + right-edge blueprint scale ticks
 * - Bottom engineering blueprint sketch: Singapore Marina Bay Sands, ArtScience Lotus &
 *   Gardens by the Bay Supertrees structural elevation fading cleanly below channels.
 */
export const AiBuildersSidebarBackdrop = memo(function AiBuildersSidebarBackdrop() {
  const id = useSvgId("ab-sidebar")
  const topGlowId = id("top-glow")
  const topRuleId = id("top-rule")
  const gridMaskGradId = id("grid-mask-grad")
  const gridMaskId = id("grid-mask")
  const gridId = id("grid")
  const bottomAuraId = id("bottom-aura")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="ai-builders-sidebar"
      className={safeZone.sidebarHost}
    >
      {/* Full-bleed top cobalt wash, hairline rule & lower blueprint grid */}
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 280 760"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={topGlowId} cx="18%" cy="0%" r="68%">
            <stop offset="0%" stopColor="var(--ab-blue)" stopOpacity="0.15" />
            <stop offset="55%" stopColor="var(--ab-blue-deep)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--sidebar)" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={topRuleId} x1="0" y1="0" x2="280" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--ab-blue)" stopOpacity="0.68" />
            <stop offset="55%" stopColor="var(--ab-blue-soft)" stopOpacity="0.2" />
            <stop offset="100%" stopColor="var(--ab-blue)" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={gridMaskGradId} x1="0" y1="470" x2="0" y2="760" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--ab-mask-white)" stopOpacity="0" />
            <stop offset="100%" stopColor="var(--ab-mask-white)" stopOpacity="0.65" />
          </linearGradient>
          <mask id={gridMaskId}>
            <rect x="0" y="470" width="280" height="290" fill={`url(#${gridMaskGradId})`} />
          </mask>
          <pattern id={gridId} width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M24 0H0V24" stroke="var(--ab-grid-line)" strokeWidth="0.75" />
          </pattern>
          <radialGradient id={bottomAuraId} cx="50%" cy="94%" r="58%">
            <stop offset="0%" stopColor="var(--ab-blue)" stopOpacity="0.13" />
            <stop offset="60%" stopColor="var(--ab-indigo)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--sidebar)" stopOpacity="0" />
          </radialGradient>
        </defs>

        <rect x="0" y="0" width="280" height="220" fill={`url(#${topGlowId})`} />
        <rect x="0" y="0" width="280" height="1.5" fill={`url(#${topRuleId})`} />
        <rect x="0" y="470" width="280" height="290" fill={`url(#${gridId})`} mask={`url(#${gridMaskId})`} />
        <rect x="0" y="470" width="280" height="290" fill={`url(#${bottomAuraId})`} />
      </svg>

      {/* Safe-zone Singapore Marina Bay blueprint clearing UserBar & hiding <200px */}
      <div className={safeZone.sidebarSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.sidebarMotif}>
          <svg
            className="absolute inset-x-0 bottom-0 h-auto w-full"
            viewBox="0 0 280 184"
            preserveAspectRatio="xMidYMax meet"
            fill="none"
          >
            <g stroke="var(--ab-blue-soft)" strokeOpacity="0.14" strokeWidth="0.75">
              {[16, 40, 64, 88, 112, 136].map((y, idx) => (
                <line key={y} x1={idx % 2 === 0 ? "270" : "274"} y1={y} x2="280" y2={y} />
              ))}
            </g>
            <MarinaBaySkylineGroup
              transform="translate(10 18) scale(0.55)"
              strokeOpacity={0.26}
              accentOpacity={0.34}
              fillOpacity={0.05}
            />
          </svg>
        </div>
      </div>
    </div>
  )
})

/**
 * AI Builders message-list backdrop (-z-10 inside isolated ConversationSurface, pointer-events: none):
 * - Restrained dual-pole cobalt + indigo obsidian radial aura & masked drafting grid
 * - Dedicated geometric AI (▲ |) industrial CAD construction blueprint in the right/center-right
 *   open space (compass arcs, 60° apex angle, R·18 fillet, 120.0/66 dimension brackets,
 *   extended dashed tangent/projection lines, registration crosshairs & right-margin scale ticks).
 */
export const AiBuildersConversationBackdrop = memo(function AiBuildersConversationBackdrop() {
  const id = useSvgId("ab-conv")
  const cobaltId = id("cobalt")
  const indigoId = id("indigo")
  const markAuraId = id("mark-aura")
  const gridMaskGradId = id("grid-mask-grad")
  const gridMaskId = id("grid-mask")
  const gridId = id("grid")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="ai-builders-conversation"
      className={safeZone.conversationHost}
    >
      {/* Full-bleed dual-pole obsidian cobalt + indigo aura & masked blueprint grid */}
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1200 760"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={cobaltId} cx="20%" cy="6%" r="54%">
            <stop offset="0%" stopColor="var(--ab-blue)" stopOpacity="0.1" />
            <stop offset="52%" stopColor="var(--ab-blue-deep)" stopOpacity="0.03" />
            <stop offset="100%" stopColor="var(--background)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={indigoId} cx="84%" cy="14%" r="50%">
            <stop offset="0%" stopColor="var(--ab-indigo)" stopOpacity="0.095" />
            <stop offset="56%" stopColor="var(--ab-indigo)" stopOpacity="0.025" />
            <stop offset="100%" stopColor="var(--background)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={markAuraId} cx="76%" cy="46%" r="34%">
            <stop offset="0%" stopColor="var(--ab-blue)" stopOpacity="0.09" />
            <stop offset="62%" stopColor="var(--ab-blue-deep)" stopOpacity="0.025" />
            <stop offset="100%" stopColor="var(--background)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={gridMaskGradId} cx="76%" cy="46%" r="48%">
            <stop offset="0%" stopColor="var(--ab-mask-white)" stopOpacity="0.72" />
            <stop offset="68%" stopColor="var(--ab-mask-white)" stopOpacity="0.2" />
            <stop offset="100%" stopColor="var(--ab-mask-white)" stopOpacity="0" />
          </radialGradient>
          <mask id={gridMaskId}>
            <rect x="0" y="0" width="1200" height="760" fill={`url(#${gridMaskGradId})`} />
          </mask>
          <pattern id={gridId} width="44" height="44" patternUnits="userSpaceOnUse">
            <path d="M44 0H0V44" stroke="var(--ab-grid-line)" strokeWidth="0.9" />
          </pattern>
        </defs>

        <rect x="0" y="0" width="1200" height="760" fill={`url(#${cobaltId})`} />
        <rect x="0" y="0" width="1200" height="760" fill={`url(#${indigoId})`} />
        <rect x="0" y="0" width="1200" height="760" fill={`url(#${gridId})`} mask={`url(#${gridMaskId})`} />
        <rect x="0" y="0" width="1200" height="760" fill={`url(#${markAuraId})`} />
      </svg>

      {/* Safe-zone geometric AI CAD blueprint clearing ChannelPinnedBar & composer, hidden <480px */}
      <div className={safeZone.convSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.convMotif}>
          <svg
            className="absolute inset-y-0 right-0 h-full w-full max-w-160"
            viewBox="0 0 640 760"
            preserveAspectRatio="xMaxYMid meet"
            fill="none"
          >
            {/* Extended architectural tangent & construction sightlines centered on the AI mark */}
            <g stroke="var(--ab-blue-soft)" strokeOpacity="0.1" strokeWidth="0.8" strokeDasharray="4 6">
              <line x1="88" y1="38" x2="608" y2="558" />
              <line x1="628" y1="80" x2="112" y2="596" />
              <line x1="72" y1="329" x2="610" y2="329" strokeOpacity="0.075" />
              <line x1="379" y1="48" x2="379" y2="626" strokeOpacity="0.075" />
            </g>

            {/* Outer compass envelope & corner sheet registration marks */}
            <circle
              cx="379"
              cy="329"
              r="196"
              stroke="var(--ab-blue)"
              strokeOpacity="0.1"
              strokeWidth="0.8"
              strokeDasharray="3 6"
            />
            <g stroke="var(--ab-blue-soft)" strokeOpacity="0.16" strokeWidth="0.8">
              <line x1="622" y1="64" x2="622" y2="636" strokeOpacity="0.08" />
              {[96, 184, 272, 360, 448, 536, 624].map((y) => (
                <line key={y} x1="616" y1={y} x2="628" y2={y} />
              ))}
              {/* Corner registration crosshairs */}
              <path d="M594 56 H606 M600 50 V62 M594 644 H606 M600 638 V650" strokeOpacity="0.2" />
            </g>

            {/* Hero AI Builders geometric CAD construction sketch */}
            <AiGeometricMarkGroup
              transform="translate(274 224) scale(1.75)"
              strokeOpacity={0.22}
              fillOpacity={0.05}
            />

            {/* Subtle technical title block footer under the CAD mark */}
            <g stroke="var(--ab-blue-soft)" strokeOpacity="0.14" strokeWidth="0.75">
              <line x1="228" y1="548" x2="546" y2="548" />
              {[228, 254, 280, 306, 332, 358, 384, 410, 436, 462, 488, 514, 540].map((x, idx) => (
                <line key={x} x1={x} y1="548" x2={x} y2={idx % 4 === 0 ? "555" : "552"} />
              ))}
            </g>
            <g
              fill="var(--ab-blue-soft)"
              fillOpacity="0.34"
              fontFamily="var(--font-mono), ui-monospace, monospace"
              fontSize="8"
              letterSpacing="0.12em"
            >
              <text x="228" y="568">AI BUILDERS · FIG 01</text>
              <text x="488" y="568">SCALE 1:1</text>
            </g>
          </svg>
        </div>
      </div>
    </div>
  )
})

/**
 * AI Builders invite landing backdrop (z-0, pointer-events: none):
 * - Dual-pole obsidian cobalt-blue + indigo ambient aura
 * - Full engineering drafting sheet frame with corner registration crosshairs,
 *   flanking AI CAD sketches, panoramic Singapore Marina Bay elevation, and bottom AI monogram.
 */
export function AiBuildersInviteBackdrop() {
  const id = useSvgId("ab-inv")
  const cobaltId = id("cobalt")
  const indigoId = id("indigo")
  const gridMaskGradId = id("grid-mask-grad")
  const gridMaskId = id("grid-mask")
  const gridId = id("grid")

  return (
    <div
      aria-hidden="true"
      data-theme-decoration="ai-builders-invite"
      className={safeZone.inviteHost}
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1440 900"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={cobaltId} cx="28%" cy="22%" r="48%">
            <stop offset="0%" stopColor="var(--ab-blue)" stopOpacity="0.22" />
            <stop offset="48%" stopColor="var(--ab-blue-deep)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--ab-ink)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={indigoId} cx="74%" cy="30%" r="46%">
            <stop offset="0%" stopColor="var(--ab-indigo)" stopOpacity="0.18" />
            <stop offset="55%" stopColor="var(--ab-indigo)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--ab-ink)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={gridMaskGradId} cx="50%" cy="46%" r="54%">
            <stop offset="0%" stopColor="var(--ab-mask-white)" stopOpacity="0.85" />
            <stop offset="70%" stopColor="var(--ab-mask-white)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--ab-mask-white)" stopOpacity="0" />
          </radialGradient>
          <mask id={gridMaskId}>
            <rect x="0" y="0" width="1440" height="900" fill={`url(#${gridMaskGradId})`} />
          </mask>
          <pattern id={gridId} width="48" height="48" patternUnits="userSpaceOnUse">
            <path d="M48 0H0V48" stroke="var(--ab-grid-line)" strokeWidth="1" />
          </pattern>
        </defs>

        <rect x="0" y="0" width="1440" height="900" fill={`url(#${cobaltId})`} />
        <rect x="0" y="0" width="1440" height="900" fill={`url(#${indigoId})`} />
        <rect x="0" y="0" width="1440" height="900" fill={`url(#${gridId})`} mask={`url(#${gridMaskId})`} />
      </svg>

      <div className={safeZone.inviteSafeBox}>
        <div data-safe-zone-motif="" className={safeZone.inviteMotif}>
          <svg
            className="absolute inset-0 h-full w-full"
            viewBox="0 0 1440 900"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
          >
            {/* Drafting sheet corner crosshairs & hairline border frame */}
            <g stroke="var(--ab-blue-soft)" strokeOpacity="0.14" strokeWidth="0.85">
              <rect
                x="32"
                y="32"
                width="1376"
                height="836"
                rx="8"
                strokeOpacity="0.08"
                strokeDasharray="6 8"
              />
              <path
                d={
                  "M24 32 H40 M32 24 V40 M1400 32 H1416 M1408 24 V40 "
                  + "M24 868 H40 M32 860 V876 M1400 868 H1416 M1408 860 V876"
                }
              />
            </g>

            {/* Flanking AI geometric CAD construction sketches */}
            <AiGeometricMarkGroup
              transform="translate(152 152) scale(1.08)"
              strokeOpacity={0.16}
              fillOpacity={0.035}
            />
            <AiGeometricMarkGroup
              transform="translate(1152 178) scale(0.92)"
              strokeOpacity={0.13}
              fillOpacity={0.03}
            />

            {/* Panoramic Singapore Marina Bay structural elevation */}
            <MarinaBaySkylineGroup
              transform="translate(290 526) scale(1.82)"
              strokeOpacity={0.2}
              accentOpacity={0.26}
              fillOpacity={0.04}
            />

            {/* Quiet geometric AI square mark */}
            <g transform="translate(696 812)" opacity="0.24">
              <rect x="0" y="0" width="48" height="48" rx="9" fill="var(--primary)" />
              <polygon points="10,36 21,12 31,36" fill="var(--ab-ink)" />
              <rect x="33" y="12" width="6" height="24" rx="1" fill="var(--ab-ink)" />
            </g>
          </svg>
        </div>
      </div>
    </div>
  )
}
