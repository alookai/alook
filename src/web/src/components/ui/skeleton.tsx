import { cn } from "@/lib/utils"

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("relative isolate overflow-hidden rounded-md bg-muted", className)}
      {...props}
      data-skeleton-shimmer="true"
    />
  )
}

export { Skeleton }
