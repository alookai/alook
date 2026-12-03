import { cn } from "@/lib/utils"

/** The one Online / Stale / Offline / unknown status pill (machines, bots, pairing). */
export function PresenceStatus({ online, known = true, stale = false, label, className }: { online: boolean; known?: boolean; stale?: boolean; label: string; className?: string }) {
  const presence = !known ? "unknown" : stale ? "stale" : online ? "online" : "offline"
  return (
    <span
      data-slot="presence-status"
      data-online={online || undefined}
      data-presence={presence}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium",
        presence === "stale"
          ? "bg-warning-tint text-warning"
          : online ? "bg-status-online/15 text-approval-pass dark:text-status-online" : "bg-muted text-muted-foreground",
        className,
      )}
    >
      <span className={cn("inline-block size-1.5 rounded-full", presence === "stale" ? "bg-warning" : online ? "bg-status-online" : known ? "bg-status-offline" : "bg-muted-foreground")} />
      {label}
    </span>
  )
}
