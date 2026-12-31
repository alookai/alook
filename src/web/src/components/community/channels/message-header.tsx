import { common_action_back } from "#paraglide/messages/common_action_back"
import { community_channels_title_loading_aria } from "#paraglide/messages/community_channels_title_loading_aria"
import {
  community_channels_title_unavailable_aria,
} from "#paraglide/messages/community_channels_title_unavailable_aria"
import type { ReactNode } from "react"
import { ChevronLeft } from "@/components/icons/lucide";
import { IconButton } from "@/components/ui/icon-button"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { cn } from "@/lib/utils"
import { Skeleton } from "@/components/ui/skeleton"
import { tid } from "@/lib/community/testids"

export type MessageHeaderTitleState = "ready" | "pending" | "unavailable"

export function MessageHeaderTitlePlaceholder({ state }: { state: Exclude<MessageHeaderTitleState, "ready"> }) {
  return <Skeleton
    data-testid={tid.messageHeaderTitleLoading}
    data-title-state={state}
    role="img"
    aria-label={
      state === "pending"
        ? community_channels_title_loading_aria()
        : community_channels_title_unavailable_aria()
    }
    className={`h-4 w-32 rounded ${state === "unavailable" ? "animate-none" : ""}`}
  />
}

export function MessageHeader({
  testId,
  leading,
  identity,
  actions,
  identityClassName,
}: {
  testId?: string
  leading?: ReactNode
  identity: ReactNode
  actions?: ReactNode
  identityClassName?: string
}) {
  return (
    <header
      role="banner"
      data-testid={testId}
      className="relative z-30 flex h-12 shrink-0 items-center gap-1 bg-background px-3"
    >
      {leading}
      <div
        data-slot="message-header-identity"
        className={cn("flex min-w-0 items-center gap-1", identityClassName)}
      >
        {identity}
      </div>
      <div
        data-slot="message-header-actions"
        className="ml-auto flex shrink-0 items-center gap-0.5 text-muted-foreground"
      >
        {actions}
      </div>
    </header>
  )
}

export type MessageHeaderMobileBackDisplay = "viewport" | "always" | "mobile-preview"

export function MessageHeaderMobileBack({
  onNavigate,
  label = common_action_back(),
  display = "viewport",
}: {
  onNavigate: () => void
  label?: string
  display?: MessageHeaderMobileBackDisplay
}) {
  const hydrated = useHydratedClient()
  return (
    <IconButton
      variant="ghost"
      size="icon"
      onClick={onNavigate}
      disabled={!hydrated}
      className={cn(
        "-ml-3 shrink-0 text-muted-foreground hover:text-foreground focus-visible:ring-inset",
        display === "mobile-preview" ? "size-11" : "size-11 sm:ml-0 sm:size-7",
        display === "viewport" && "sm:hidden",
      )}
      tooltip={label}
    >
      <ChevronLeft className="size-5" />
    </IconButton>
  )
}
