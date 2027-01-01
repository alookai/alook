"use client"

import type { ComponentProps, CSSProperties, HTMLAttributes, ReactNode } from "react"
import { MessageList } from "@/components/community/messages/list/message-list"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { ConversationActivityContext, useConversationPresentation } from "@/contexts/view-activity"
import { PUSH_E2E_DISPATCH_EVENT } from "@alook/shared/analytics"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useNativeKeyboard } from "@/hooks/use-native-keyboard"
import { useSuppressHydratedSkeleton } from "@/hooks/use-pending-skeleton-host"
import { tid } from "@/lib/community/testids"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useThemePackDecorations } from "@/lib/theme/pack-decorations"
import { useThemeScope } from "@/lib/theme/theme-scope"

const DESKTOP_MAIN_BACKDROP_STYLE = { "--alook-main-backdrop-top": "0px" } as CSSProperties

type ConversationSurfaceSubtype = "dm" | "text" | "thread"

type ConversationFooterAttributes = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  [key: `data-${string}`]: string | boolean | undefined
}

export function ConversationSurface({
  channelId,
  subtype,
  embedded = false,
  secondary = false,
  loadingPending = false,
  loadingPendingLabel,
  navSeqKey,
  header,
  topOverlay,
  bodyOverride,
  messageListProps,
  footer,
  footerProps,
  inputActive,
  sidePanel,
  dialogs,
}: {
  channelId: string
  subtype?: ConversationSurfaceSubtype
  embedded?: boolean
  secondary?: boolean
  loadingPending?: boolean
  loadingPendingLabel?: string
  navSeqKey?: number | string | null
  header: ReactNode
  topOverlay?: ReactNode
  bodyOverride?: ReactNode
  messageListProps?: Omit<ComponentProps<typeof MessageList>, "channelId">
  footer: ReactNode
  footerProps?: ConversationFooterAttributes
  inputActive?: boolean
  sidePanel?: ReactNode
  dialogs?: ReactNode
}) {
  const Body = embedded ? "div" : "main"
  const isSecondary = embedded || secondary
  const suppressSkeleton = useSuppressHydratedSkeleton()
  const keyboard = useNativeKeyboard()
  const presented = useConversationPresentation()
  useFinishAnalyticsTimerOnPaint(
    "nav",
    presented && !secondary && !loadingPending,
    `${channelId}:${navSeqKey ?? ""}:${messageListProps?.scrollToMessageId ?? ""}`,
    { matchId: channelId, waiting: presented && !secondary && loadingPending },
  )
  useFinishAnalyticsTimerOnPaint(PUSH_E2E_DISPATCH_EVENT, presented && !secondary && !loadingPending,
    `${channelId}:${navSeqKey ?? ""}:${messageListProps?.scrollToMessageId ?? ""}`, { matchId: channelId })
  const overlayGpuKeyboard = presented && keyboard?.mode === "overlay-gpu"
  const breakpoint = useBreakpoint()
  const themeScope = useThemeScope()
  const decorations = useThemePackDecorations(themeScope.packId)
  const ConversationBackdrop = decorations?.conversationBackdrop
  const MainBackdrop = breakpoint !== "mobile" ? decorations?.mainBackdrop : undefined

  return (
    <>
      {header}
      <Body
        data-slot={suppressSkeleton ? undefined : "community-conversation-surface"}
        data-channel-id={channelId}
        data-testid={!isSecondary && loadingPending && !suppressSkeleton ? tid.conversationResolutionPending : undefined}
        aria-busy={!isSecondary && loadingPending && !suppressSkeleton ? true : undefined}
        aria-label={!isSecondary && loadingPending && !suppressSkeleton ? loadingPendingLabel : undefined}
        data-community-conversation-subtype={subtype && subtype !== "dm" ? subtype : undefined}
        className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {ConversationBackdrop && (
          <div
            aria-hidden
            data-slot="community-conversation-backdrop"
            className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          >
            <ConversationBackdrop mode={themeScope.mode} />
          </div>
        )}
        {MainBackdrop && (
          <div
            aria-hidden
            data-slot="community-main-backdrop"
            data-pane-main-backdrop=""
            style={DESKTOP_MAIN_BACKDROP_STYLE}
            className="pointer-events-none absolute inset-0 z-10 overflow-hidden max-sm:hidden"
          >
            <MainBackdrop mode={themeScope.mode} />
          </div>
        )}
        <ConversationFooterSlotProvider reserveAccessorySlot>
          {topOverlay}
          {(bodyOverride !== undefined || messageListProps) && (
            <div
              data-slot="community-message-list-clip"
              className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            >
              <div
                data-slot="community-message-list-keyboard-layer"
                data-alook-kb-gpu-layer={overlayGpuKeyboard ? "true" : undefined}
                className={`flex min-h-0 min-w-0 flex-1 flex-col${overlayGpuKeyboard ? " alook-kb-gpu-layer" : ""}`}
              >
                {bodyOverride !== undefined
                  ? bodyOverride
                  : messageListProps
                    ? <MessageList key={channelId} channelId={channelId} {...messageListProps} />
                    : null}
              </div>
            </div>
          )}
          <ConversationFooterShell
            {...footerProps}
            className={footerProps?.className ? `relative z-1 ${footerProps.className}` : "relative z-1"}
          >
            {inputActive !== undefined
              ? (
                  <ConversationActivityContext value={inputActive}>
                    {footer}
                  </ConversationActivityContext>
                )
              : footer}
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </Body>
      {sidePanel}
      {dialogs}
    </>
  )
}
