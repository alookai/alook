"use client"

import { useNumberTicker } from "@/hooks/use-number-ticker"
import { cn } from "@/lib/utils"

export interface NumberTickerProps {
  value: number
  decimals?: number
  compact?: boolean
  className?: string
  duration?: number
}

export function NumberTicker({
  value,
  decimals = 0,
  compact = false,
  className,
  duration,
}: NumberTickerProps) {
  const { formatted, tokens, hostRef, trackRef } = useNumberTicker({
    value,
    decimals,
    compact,
    duration,
  })

  return (
    <span
      ref={hostRef}
      role="img"
      data-slot="number-ticker"
      aria-label={formatted}
      className={cn("inline-flex items-center leading-none tabular-nums", className)}
    >
      <span ref={trackRef} aria-hidden="true" className="inline-flex items-center">
        {tokens.map((token) => (
          <span
            key={token.key}
            data-ticker-slot={token.key}
            className="relative inline-flex h-[1.15em] items-center justify-center overflow-y-clip leading-none"
          >
            <span data-ticker-part="active" className="inline-block leading-none">
              {token.char}
            </span>
          </span>
        ))}
      </span>
    </span>
  )
}
