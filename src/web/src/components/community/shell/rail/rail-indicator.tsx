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
        "pointer-events-none absolute left-0 inset-y-0 my-auto w-1 rounded-r-full bg-foreground transition-opacity duration-150 motion-reduce:transition-none",
        hidden
          ? "h-0 opacity-0"
          : presentation.active
            ? "h-8"
            : `${presentation.showDot ? "h-2.5" : "h-0"} group-hover:h-5 group-has-[:focus-visible]:h-5`,
      ].join(" ")}
    />
  )
}
