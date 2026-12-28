"use client"

import type { ComponentProps, ReactNode } from "react"
import { CircleAlert } from "lucide-react"

import { cn } from "@/lib/utils"

export type AlertVariant = "default" | "error" | "warning"

export interface AlertProps extends Omit<ComponentProps<"div">, "title" | "role"> {
  variant?: AlertVariant
  compact?: boolean
  title?: ReactNode
  action?: ReactNode
  icon?: ReactNode | false
  role?: ComponentProps<"div">["role"] | false
}

const ALERT_VARIANT_CLASSES: Record<AlertVariant, string> = {
  default: "border bg-muted/30 text-muted-foreground",
  error: "border bg-muted/30 text-muted-foreground",
  warning: "border-warning/30 bg-warning/5 text-muted-foreground",
}

export function Alert({
  variant = "default",
  compact = false,
  title,
  action,
  icon,
  role,
  className,
  children,
  ...props
}: AlertProps) {
  const resolvedRole = role === false ? undefined : (role ?? (variant === "error" ? "alert" : "status"))
  const iconClass = cn(
    "shrink-0",
    compact ? "size-3.5" : "size-4",
    title ? "mt-0.5" : undefined,
    variant === "warning" ? "text-warning" : "text-muted-foreground",
  )

  return (
    <div
      data-slot="alert"
      data-variant={variant}
      role={resolvedRole}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border",
        compact ? "px-2.5 py-2 text-xs" : "p-3 text-sm",
        ALERT_VARIANT_CLASSES[variant],
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "flex min-w-0 flex-1 gap-2",
          title ? "items-start" : "items-center",
        )}
      >
        {icon === false ? null : (
          icon ?? <CircleAlert aria-hidden="true" className={iconClass} />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {title ? (
            <span className="font-medium text-foreground">{title}</span>
          ) : null}
          {children ? (
            <span className="min-w-0 leading-relaxed">{children}</span>
          ) : null}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}
