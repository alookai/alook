import * as React from "react"

import { cn } from "@/lib/utils"

export type CharacterCountLevel = "ok" | "near" | "full"

export function characterCountLevel(length: number, max: number): CharacterCountLevel {
  if (length >= max) return "full"
  if (length >= max * 0.9) return "near"
  return "ok"
}

export function isOverCharacterLimit(value: string, max: number): boolean {
  return value.length > max
}

const LEVEL_CLASS: Record<CharacterCountLevel, string> = {
  ok: "text-muted-foreground",
  near: "text-warning",
  full: "text-destructive",
}

export function CharacterCounter({ id, length, max, className }: { id?: string; length: number; max: number; className?: string }) {
  const level = characterCountLevel(length, max)
  const over = length > max
  return (
    <p
      id={id}
      data-slot="character-counter"
      data-level={level}
      aria-live={level === "ok" ? "off" : "polite"}
      className={cn("text-xs tabular-nums transition-colors duration-150", LEVEL_CLASS[level], className)}
    >
      {length} / {max}
      {over ? <span className="sr-only"> characters, {length - max} over the limit</span> : <span className="sr-only"> characters</span>}
    </p>
  )
}

export function useOverLimitReport(over: boolean, onOverLimitChange?: (over: boolean) => void) {
  const report = React.useRef(onOverLimitChange)
  report.current = onOverLimitChange
  React.useEffect(() => {
    report.current?.(over)
  }, [over])
}
