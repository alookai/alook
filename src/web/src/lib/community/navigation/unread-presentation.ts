export type UnreadPresentationInput = {
  accountUnread: boolean
  reserved?: boolean
  active?: boolean
  muted?: boolean
  passive?: boolean
  suppressed?: boolean
}

export type UnreadPresentationDecision = {
  accountUnread: boolean
  reserved: boolean
  active: boolean
  muted: boolean
  passive: boolean
  suppressed: boolean
  effectiveUnread: boolean
  emphasize: boolean
  showDot: boolean
  state: "idle" | "unread" | "passive" | "active" | "muted" | "reserved" | "suppressed"
}

export function selectUnreadPresentation({
  accountUnread,
  reserved = false,
  active = false,
  muted = false,
  passive = false,
  suppressed = false,
}: UnreadPresentationInput): UnreadPresentationDecision {
  const effectiveUnread = accountUnread && !reserved && !suppressed
  return {
    accountUnread,
    reserved,
    active,
    muted,
    passive,
    suppressed,
    effectiveUnread,
    emphasize: effectiveUnread && !active && !muted && !passive,
    showDot: effectiveUnread && !active,
    state: suppressed
      ? "suppressed"
      : reserved && accountUnread
        ? "reserved"
        : active
          ? "active"
          : muted
            ? "muted"
            : effectiveUnread
              ? passive
                ? "passive"
                : "unread"
              : "idle",
  }
}
