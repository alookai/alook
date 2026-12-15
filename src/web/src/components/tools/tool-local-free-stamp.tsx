import { Separator } from "@/components/ui/separator"
import { cn } from "@/lib/utils"

type ToolLocalFreeStampProps = {
  className?: string
  title?: string
  subtitle?: string
}

export function ToolLocalFreeStamp({
  className,
  title = "100% LOCAL & FREE",
  subtitle = "IN BROWSER · ZERO UPLOAD",
}: ToolLocalFreeStampProps) {
  return (
    <div
      data-slot="tool-local-free-stamp"
      className={cn(
        "pointer-events-none inline-flex -rotate-6 flex-col items-center rounded-sm border-2 border-current p-1 text-primary opacity-90 mix-blend-multiply select-none dark:mix-blend-normal",
        className,
      )}
    >
      <div className="flex flex-col items-center rounded-xs border border-dashed border-current/70 px-3 py-1.5 text-center">
        <span className="font-mono text-xs leading-none font-bold tracking-wider whitespace-nowrap">
          {title}
        </span>
        <Separator className="my-1 bg-current/35" />
        <span className="font-mono text-xs leading-none font-medium tracking-tight whitespace-nowrap opacity-85">
          {subtitle}
        </span>
      </div>
    </div>
  )
}
