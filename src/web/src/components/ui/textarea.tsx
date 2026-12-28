import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-lg border border-input bg-control-field px-2 py-2",
        "text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring",
        "focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed",
        "disabled:bg-control-field-disabled disabled:opacity-50 aria-invalid:border-destructive",
        "aria-invalid:ring-3 aria-invalid:ring-destructive/20 sm:text-sm pointer-coarse:text-[max(16px,1rem)]",
        "dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
