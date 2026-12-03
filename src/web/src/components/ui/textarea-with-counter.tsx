"use client"

import * as React from "react"

import { CharacterCounter, countCharacters, useOverLimitReport } from "@/components/ui/character-counter"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

type TextareaWithCounterProps = Omit<React.ComponentProps<typeof Textarea>, "value" | "onChange" | "maxLength"> & {
  value: string
  onChange: (value: string) => void
  maxLength: number
  measure?: (value: string) => number
  unit?: string
  label?: React.ReactNode
  onOverLimitChange?: (over: boolean) => void
  containerClassName?: string
  counterClassName?: string
}

export function TextareaWithCounter({ id, value, onChange, maxLength, measure = countCharacters, unit, label, required, onOverLimitChange, containerClassName, counterClassName, ...props }: TextareaWithCounterProps) {
  const generatedId = React.useId()
  const textareaId = id ?? generatedId
  const counterId = `${textareaId}-counter`
  const length = measure(value)
  const over = length > maxLength
  useOverLimitReport(over, onOverLimitChange)
  return (
    <div data-slot="textarea-with-counter" className={cn("flex flex-col gap-2", containerClassName)}>
      {label ? (
        <Label htmlFor={textareaId}>
          {label}
          {required ? <span className="text-muted-foreground" aria-hidden>*</span> : null}
        </Label>
      ) : null}
      <Textarea
        {...props}
        id={textareaId}
        value={value}
        required={required}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={over || props["aria-invalid"] || undefined}
        aria-describedby={cn(props["aria-describedby"], counterId)}
      />
      <CharacterCounter id={counterId} length={length} max={maxLength} unit={unit} className={cn("self-end", counterClassName)} />
    </div>
  )
}
