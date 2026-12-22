"use client"

const QUOTA_RING_RADIUS = 6.75
const QUOTA_RING_CIRCUMFERENCE = 2 * Math.PI * QUOTA_RING_RADIUS

function quotaToneRingClass(remainingPct: number): string {
  if (remainingPct <= 10) return "text-destructive"
  if (remainingPct <= 25) return "text-warning"
  return "text-status-online"
}

export function QuotaRing({
  remainingPct,
  className = "size-4 shrink-0",
}: {
  remainingPct: number
  className?: string
}) {
  const clamped = Math.max(0, Math.min(100, remainingPct))
  const offset = QUOTA_RING_CIRCUMFERENCE * (1 - clamped / 100)
  return (
    <svg aria-hidden="true" data-quota-ring="" viewBox="0 0 18 18" className={className}>
      <circle
        cx="9"
        cy="9"
        r={QUOTA_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        className="text-foreground/15"
      />
      {clamped > 0 && (
        <circle
          cx="9"
          cy="9"
          r={QUOTA_RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeDasharray={QUOTA_RING_CIRCUMFERENCE}
          strokeDashoffset={offset}
          transform="rotate(-90 9 9)"
          className={quotaToneRingClass(clamped)}
        />
      )}
    </svg>
  )
}
