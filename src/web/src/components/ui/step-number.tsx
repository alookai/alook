"use client"

import { Check } from "@/components/icons/lucide"
import { cn } from "@/lib/utils"

export type StepNumberState = "active" | "done" | "pending"

export function StepNumber({
  step,
  state = "active",
  showCheckWhenDone = false,
  spinning = false,
  className,
}: {
  step: number
  state?: StepNumberState
  showCheckWhenDone?: boolean
  spinning?: boolean
  className?: string
}) {
  return (
    <span
      data-slot="step-number"
      data-state={state}
      translate="no"
      className={cn(
        "relative grid size-6 shrink-0 place-items-center rounded-full text-xs font-medium",
        state === "done"
          ? "bg-status-online text-white"
          : state === "pending"
            ? "bg-muted text-muted-foreground"
            : "bg-primary text-primary-foreground",
        className,
      )}
    >
      {spinning ? (
        <span
          className={
            "absolute -inset-0.75 rounded-full border-2 border-primary/30 border-t-primary "
            + "animate-spin motion-reduce:animate-none"
          }
        />
      ) : null}
      {state === "done" && showCheckWhenDone ? (
        <Check aria-hidden="true" className="size-3.5" />
      ) : (
        <span translate="no">{step}</span>
      )}
    </span>
  )
}
