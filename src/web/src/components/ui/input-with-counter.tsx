"use client"

import * as React from "react"

import { CharacterCounter, isOverCharacterLimit, useOverLimitReport } from "@/components/ui/character-counter"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"

type InputWithCounterProps = Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "maxLength"> & {
  value: string
  onChange: (value: string) => void
  maxLength: number
  label?: React.ReactNode
  onOverLimitChange?: (over: boolean) => void
  containerClassName?: string
}

export function InputWithCounter({ id, value, onChange, maxLength, label, required, onOverLimitChange, containerClassName, ...props }: InputWithCounterProps) {
  const generatedId = React.useId()
  const inputId = id ?? generatedId
  const counterId = `${inputId}-counter`
  const over = isOverCharacterLimit(value, maxLength)
  useOverLimitReport(over, onOverLimitChange)
  return (
    <div data-slot="input-with-counter" className={cn("flex flex-col gap-2", containerClassName)}>
      {label ? (
        <Label htmlFor={inputId}>
          {label}
          {required ? <span className="text-muted-foreground" aria-hidden>*</span> : null}
        </Label>
      ) : null}
      <Input
        {...props}
        id={inputId}
        value={value}
        required={required}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={over || props["aria-invalid"] || undefined}
        aria-describedby={cn(props["aria-describedby"], counterId)}
      />
      <CharacterCounter id={counterId} length={value.length} max={maxLength} className="self-end" />
    </div>
  )
}
