export function ChannelUnreadIndicator({ visible, hidden = false, dot = false }: { visible: boolean; hidden?: boolean; dot?: boolean }) {
  const shown = visible && !hidden
  return <span aria-hidden="true" data-slot="community-channel-unread-indicator"
    className={`pointer-events-none absolute -left-2 inset-y-0 my-auto w-1 ${dot ? "rounded-full" : "rounded-r-full"} bg-foreground transition-opacity duration-150 motion-reduce:transition-none ${shown ? "opacity-100" : "opacity-0"} ${shown ? dot ? "h-1" : "h-2.5" : "h-0"}`} />
}
