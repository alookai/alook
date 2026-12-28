import { LoaderCircle } from "lucide-react"

import { cn } from "@/lib/utils"

const SPINNER_SIZES = {
  xs: "size-3",
  sm: "size-3.5",
  md: "size-4",
} as const

export type SpinnerSize = keyof typeof SPINNER_SIZES

export function Spinner({
  size = "md",
  label,
  className,
}: {
  size?: SpinnerSize
  label?: string
  className?: string
}) {
  const icon = (
    <LoaderCircle
      data-slot="spinner"
      aria-hidden="true"
      className={cn(
        "shrink-0 animate-spin motion-reduce:animate-none",
        SPINNER_SIZES[size],
        className,
      )}
    />
  )
  if (label !== undefined) {
    return (
      <span role="status" className="inline-flex items-center gap-1.5">
        {icon}
        <span>{label}</span>
      </span>
    )
  }
  return icon
}
