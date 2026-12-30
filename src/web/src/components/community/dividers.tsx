import { common_label_new } from "#paraglide/messages/common_label_new"
import { Separator } from "@/components/ui/separator"
import { tid } from "@/lib/community/testids"

export function DateDivider({ label }: { label: string }) {
  return (
    <div data-slot="message-date-divider" className="my-2 flex items-center gap-2">
      <Separator className="flex-1 bg-(--message-date-divider,var(--border))" />
      <span className="text-xs text-muted-foreground" suppressHydrationWarning>{label}</span>
      <Separator className="flex-1 bg-(--message-date-divider,var(--border))" />
    </div>
  )
}

export function NewDivider({ dateLabel }: { dateLabel?: string }) {
  // `data-new-divider` lets `useConversationScroll` locate this element via
  // `querySelector` instead of relying on `[data-msg-id]` — see
  // use-conversation-scroll.ts.
  // When the unread boundary lands on the first message of a new day, the
  // date label merges onto the same red line (centered) instead of rendering
  // a separate date-divider row above it.
  return (
    <div data-new-divider data-testid={tid.newDivider} className="my-1 grid items-center">
      <div className="col-start-1 row-start-1 flex items-center gap-2">
        <Separator className="flex-1 bg-destructive/60" />
        {dateLabel && (
          <>
            <span className="text-xs font-semibold text-destructive" suppressHydrationWarning>{dateLabel}</span>
            <Separator className="flex-1 bg-destructive/60" />
          </>
        )}
      </div>
      <span
        className={[
          "pointer-events-none col-start-1 row-start-1 justify-self-end rounded-sm",
          "bg-destructive px-1.5 py-0.5 text-xs font-bold",
        ].join(" ")}
        style={{ color: "var(--destructive-foreground)" }}
      >
        {common_label_new()}
      </span>
    </div>
  )
}
