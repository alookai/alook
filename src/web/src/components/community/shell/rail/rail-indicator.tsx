import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"

export function RailIndicator({
  active,
  unread,
  testId,
  hidden,
}: {
  active?: boolean
  unread?: boolean
  testId?: string
  hidden?: boolean
}) {
  const presentation = selectUnreadPresentation({
    accountUnread: unread === true,
    active: active === true,
  })
  return (
    <span
      data-slot="community-server-rail-indicator"
      data-testid={testId}
      data-active={presentation.active ? "true" : undefined}
      data-idle={!presentation.active && !presentation.showDot ? "true" : undefined}
      className={[
        "absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-foreground transition-[height] duration-150",
        hidden
          ? "h-0 opacity-0"
          : presentation.active
            ? "h-8"
            : `${presentation.showDot ? "h-2.5" : "h-0"} group-hover:h-5 group-has-[:focus-visible]:h-5`,
      ].join(" ")}
    />
  )
}
