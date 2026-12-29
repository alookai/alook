import * as React from "react"
import { common_nav_aria } from "#paraglide/messages/common_nav_aria"
import { cn } from "@/lib/utils"

function AppBackground({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-(--app-frame)",
        className,
      )}
      {...props}
    />
  )
}

function AppSurface({ className, ...props }: React.ComponentProps<"main">) {
  return (
    <main
      className={cn(
        "flex-1 min-h-0 rounded-xl bg-background shadow-(--e1) ring-1 ring-border/40 overflow-hidden flex flex-col",
        className,
      )}
      {...props}
    />
  )
}

function AppRail({ className, ...props }: React.ComponentProps<"nav">) {
  return (
    <nav
      aria-label={common_nav_aria()}
      className={cn(
        "flex h-full w-14 flex-col items-center pt-1 pb-2 gap-1",
        className,
      )}
      {...props}
    />
  )
}

export { AppBackground, AppSurface, AppRail }
