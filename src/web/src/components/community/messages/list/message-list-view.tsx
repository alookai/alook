import {
  community_bots_local_triggers_delete_loading,
} from "#paraglide/messages/community_bots_local_triggers_delete_loading"
import { community_messages_delete_confirm_label } from "#paraglide/messages/community_messages_delete_confirm_label"
import { community_messages_delete_desc } from "#paraglide/messages/community_messages_delete_desc"
import {
  community_messages_delete_thread_confirm_label,
} from "#paraglide/messages/community_messages_delete_thread_confirm_label"
import { community_messages_delete_thread_desc } from "#paraglide/messages/community_messages_delete_thread_desc"
import { community_messages_delete_thread_title } from "#paraglide/messages/community_messages_delete_thread_title"
import { community_messages_delete_title } from "#paraglide/messages/community_messages_delete_title"
import { community_messages_list_loading_older } from "#paraglide/messages/community_messages_list_loading_older"
import { overlayLoad } from "@/lib/overlay-load"
import type { ReactNode, RefObject } from "react"
import { createPortal } from "react-dom"
import { ConversationResolutionErrorFrame } from "../../channels/conversation-resolution-error-frame"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import { tid } from "@/lib/community/testids"
import { renderMessageListHero } from "./message-list-row"
import { ComposerAccessoryRail, MessageSelectionFooter } from "../composer/composer-accessory-rail"
import { SelectionQuotePill } from "../message-selection-quote-overlay"
import { MessageListSelectModeContext } from "../markdown/message-block-action-bar"
import { MessageSelectionQuoteHostContext } from "@/hooks/community/use-message-selection-quote"
import type { MessageSelectionQuoteHost, ResolvedMessageSelectionQuote } from "@/lib/community/messages/message-selection-quote"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { MessageListController } from "./message-list-controller"
import type { ResolvedMessageListProps } from "./message-list-types"

const loadShellOverlaysBundle = () => import("../../shell/shell-overlays-bundle")

const MessageShareDialog = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((module) => module.MessageShareDialog),
).Component
const ForwardMessageDialog = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((module) => module.ForwardMessageDialog),
).Component

type SelectionQuoteViewState = {
  selectionQuote: ResolvedMessageSelectionQuote | null
  quoteSelection: () => void
  iframeSelectionHost?: MessageSelectionQuoteHost
}

export function renderMessageListView(
  props: ResolvedMessageListProps,
  controller: MessageListController,
  renderRows: () => ReactNode,
  footerSlot: HTMLDivElement | null = null,
  accessoryFooterSlot: HTMLDivElement | null = null,
  capsuleHeight = 0,
  selectionQuoteState?: SelectionQuoteViewState,
  suppressSkeleton = false,
  streamRowRef?: RefObject<HTMLDivElement | null>,
  timelineSlot?: ReactNode,
) {
  const showError = props.messages.length === 0 && !!props.initialLoadError
  const showSkeleton = controller.initialPosition.showSkeleton && !showError
  const isEmpty = (props.messages.length === 0 && !(props.privateEvents?.length)) || controller.items.length === 0
  const activeQuote = !controller.selectMode ? selectionQuoteState?.selectionQuote ?? null : null
  const canForward = Boolean(props.channelId && !props.disableForward)
  const trailingContent = props.trailingContent ? (
    <MessageListSelectModeContext value={controller.selectMode}>
      {selectionQuoteState?.iframeSelectionHost ? (
        <MessageSelectionQuoteHostContext.Provider value={selectionQuoteState.iframeSelectionHost}>
          {props.trailingContent}
        </MessageSelectionQuoteHostContext.Provider>
      ) : props.trailingContent}
    </MessageListSelectModeContext>
  ) : null
  return (
    <div
      data-message-list-skeleton={showSkeleton && !suppressSkeleton ? "" : undefined}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {activeQuote && selectionQuoteState && (
        <SelectionQuotePill
          quote={activeQuote}
          hoverCapable={props.hoverCapable}
          onQuote={selectionQuoteState.quoteSelection}
        />
      )}
      {controller.selectMode && footerSlot && createPortal(
        <MessageSelectionFooter
          selectedCount={controller.selectedIds.size}
          onCancel={controller.exitSelect}
          onCopy={() => { void controller.copySelectedMessages() }}
          onForward={canForward ? () => controller.setForwardOpen(true) : undefined}
          onShare={() => controller.setShareOpen(true)}
        />,
        footerSlot,
      )}
      {controller.initialPosition.contentInteractive && !controller.selectMode && accessoryFooterSlot && createPortal(
        controller.scrollIndicatorStore ? (
          <ComposerAccessoryRail
            typingNames={props.typingUsers}
            typingScope={props.typingScope}
            resolveUserName={props.resolveUserName}
            scrollIndicatorStore={controller.scrollIndicatorStore}
            scrollCount={controller.pillMode === "jump" ? props.unreadCount : undefined}
            scrollMode={controller.pillMode}
            onScroll={controller.pillOnClick}
            scrollError={controller.pillError}
            onJumpToMyLastMessage={controller.hasLastViewerMessage ? controller.jumpToLastViewerMessage : undefined}
            trailingAccessory={props.composerAccessoryEnd}
          />
        ) : (
          <ComposerAccessoryRail
            typingNames={props.typingUsers}
            typingScope={props.typingScope}
            resolveUserName={props.resolveUserName}
            scrollCount={controller.pillCount}
            scrollMode={controller.pillMode}
            onScroll={controller.pillOnClick}
            scrollError={controller.pillError}
            myLastMessageDirection={controller.myLastMessageDirection}
            onJumpToMyLastMessage={controller.hasLastViewerMessage ? controller.jumpToLastViewerMessage : undefined}
            trailingAccessory={props.composerAccessoryEnd}
          />
        ),
        accessoryFooterSlot,
      )}
      {controller.shareOpen && controller.selectedMessages.length > 0 && (
        <MessageShareDialog
          loadControl={overlayLoad(controller.closeShare)}
          m={controller.selectedMessages}
          open={controller.shareOpen}
          onClose={controller.closeShare}
        />
      )}
      {controller.forwardOpen && props.channelId && controller.selectedMessages.length > 0 && (
        <ForwardMessageDialog
          loadControl={overlayLoad(controller.closeForward)}
          open={controller.forwardOpen}
          onOpenChange={(open) => { if (!open) controller.closeForward() }}
          sourceChannelId={props.channelId}
          messages={controller.selectedMessages}
          onForwarded={controller.closeForward}
        />
      )}
      {controller.deletingMessage && (
        <ConfirmDialog
          alert
          open
          onOpenChange={(open) => { if (!open) controller.closeDeleteDialog() }}
          title={
            controller.deletingMessageHasThread
              ? community_messages_delete_thread_title()
              : community_messages_delete_title()
          }
          description={controller.deletingMessageHasThread
            ? community_messages_delete_thread_desc()
            : community_messages_delete_desc()}
          error={controller.deletingError}
          confirmLabel={
            controller.deletingMessageHasThread
              ? community_messages_delete_thread_confirm_label()
              : community_messages_delete_confirm_label()
          }
          loadingLabel={community_bots_local_triggers_delete_loading()}
          loading={controller.deletingPending}
          onConfirm={controller.confirmDeleteMessage}
        />
      )}
      <div
        ref={streamRowRef}
        data-slot="message-stream-row"
        className="@container/message-stream relative flex min-h-0 min-w-0 flex-1"
      >
        <ScrollAreaRoot data-alook="message-stream" data-message-scroller-boundary className="relative isolate min-h-0 min-w-0 flex-1">
          <div
            data-slot="message-list-fade-layer"
            data-fade-static={capsuleHeight >= CONVERSATION_TAIL_SPACE_PX ? "" : undefined}
            className="relative z-10 size-full min-h-0 min-w-0 alook-rounded-inherit"
          >
            <ScrollAreaViewport
              ref={controller.scrollRef}
              data-testid={suppressSkeleton ? undefined : tid.messageScroller}
              data-composer-occlusion={capsuleHeight}
              data-pagination-enabled={controller.paginationEnabled ? "true" : "false"}
              aria-busy={showSkeleton}
              tabIndex={showSkeleton ? 0 : undefined}
              className="h-full overflow-x-clip overflow-y-auto overscroll-contain [overflow-anchor:none]"
            >
              <ScrollAreaContent
                data-message-list-content
                data-initial-position-phase={controller.initialPosition.phase}
                data-read-position-ready={controller.readPositionReady ? "true" : "false"}
                data-following-tail={controller.followingTail ? "true" : "false"}
                aria-hidden="false"
                style={props.hasFloatingTopBar ? { paddingTop: "4rem" } : undefined}
                className={
                  showError
                    ? "flex min-h-full flex-col"
                    : `${props.alignTop ? "min-h-full" : "flex min-h-full flex-col"} ${isEmpty ? "pt-8" : ""} pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)`
                }
              >
              {showError ? (
                <ConversationResolutionErrorFrame as="div" source="message_list" error={props.initialLoadError} retrying={!!props.retryingInitialLoad}
                  onRetry={props.onRetryInitialLoad ?? (() => {})} />
              ) : controller.initialPosition.phase === "skeleton" ? (
                suppressSkeleton ? null : (
                  props.kind === "thread" && props.hero ? (
                    <>
                      <div className="mb-6 pt-8">{renderMessageListHero(props)}</div>
                      <MessageListSkeletonContent variant={props.variant} capsuleHeight={capsuleHeight} />
                    </>
                  ) : (
                    <MessageListSkeletonContent variant={props.variant} capsuleHeight={capsuleHeight} />
                  )
                )
              ) : (
                <>
                  {isEmpty
                    ? <>
                        <div className="mt-auto flex flex-col">
                          {!props.historyStartKnown && props.isFetchingOlder ? (
                            <div className="flex h-8 items-center justify-center text-xs text-muted-foreground">
                              <span role="status">{community_messages_list_loading_older()}</span>
                            </div>
                          ) : props.historyStartKnown ? <div className="mb-6">{renderMessageListHero(props)}</div> : null}
                        </div>
                        {trailingContent ? (
                          <div data-message-trailing-content="">{trailingContent}</div>
                        ) : null}
                        <div aria-hidden="true" data-message-empty-tail className="shrink-0" style={{ height: capsuleHeight }} />
                      </>
                    : <>
                        {renderRows()}
                        {trailingContent ? (
                          <div data-message-trailing-content="" style={capsuleHeight > 0 ? { marginTop: -capsuleHeight, paddingBottom: capsuleHeight } : undefined}>
                            {trailingContent}
                          </div>
                        ) : null}
                      </>}
                </>
              )}
              </ScrollAreaContent>
            </ScrollAreaViewport>
          </div>
          <ScrollBar orientation="vertical" />
        </ScrollAreaRoot>
        {timelineSlot}
      </div>
    </div>
  )
}

export function MessageListSkeleton({ variant = "channel", capsuleHeight = CONVERSATION_TAIL_SPACE_PX }: { variant?: "channel" | "dm"; capsuleHeight?: number }) {
  return (
    <div
      aria-busy="true"
      data-message-list-skeleton
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <ScrollAreaRoot data-alook="message-stream" data-message-scroller-boundary className="relative isolate min-h-0 min-w-0 flex-1">
        <div
          data-slot="message-list-fade-layer"
          data-fade-static={capsuleHeight >= CONVERSATION_TAIL_SPACE_PX ? "" : undefined}
          className="relative z-10 size-full min-h-0 min-w-0 alook-rounded-inherit"
        >
          <ScrollAreaViewport
            data-testid={tid.messageScroller}
            data-composer-occlusion={capsuleHeight}
            data-pagination-enabled="false"
            className="h-full overflow-x-clip overflow-y-auto overscroll-contain [overflow-anchor:none]"
          >
            <ScrollAreaContent
              data-message-list-content
              className="flex min-h-full flex-col pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pt-8"
            >
              <MessageListSkeletonContent variant={variant} capsuleHeight={capsuleHeight} />
            </ScrollAreaContent>
          </ScrollAreaViewport>
        </div>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>
    </div>
  )
}

function MessageListSkeletonContent({ variant, capsuleHeight = CONVERSATION_TAIL_SPACE_PX }: { variant: "channel" | "dm"; capsuleHeight?: number }) {
  const clusters: number[][] = [
    [220, 140],
    [180],
    [260, 90, 200],
    [120, 240],
    [200],
  ]
  return (
    <SkeletonGroup className="mt-auto flex flex-col">
      <div className="mb-6">
        {variant === "dm" ? (
          <>
            <Skeleton className="mb-3 size-16 rounded-full" />
            <Skeleton className="h-8 w-48 rounded" />
            <Skeleton className="mt-2 h-5 w-72 rounded" />
          </>
        ) : (
          <>
            <Skeleton className="mb-2 size-12 rounded-full" />
            <Skeleton className="h-7 w-40 rounded" />
            <Skeleton className="mt-2 h-5 w-80 max-w-full rounded" />
          </>
        )}
      </div>
      <div className="flex flex-col gap-3">
        {clusters.map((lines, index) => (
          <div key={index} className="flex gap-3 pt-1.5">
            <Skeleton className="size-10 shrink-0 rounded-full" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex items-center gap-2">
                <Skeleton className="h-4 w-24 rounded" />
                <Skeleton className="h-3 w-14 rounded" />
              </div>
              {lines.map((width, lineIndex) => (
                <Skeleton key={lineIndex} className="h-3.5 rounded" style={{ width }} />
              ))}
            </div>
          </div>
        ))}
      </div>
      <div
        aria-hidden="true"
        data-message-list-skeleton-tail
        className="shrink-0"
        style={{ height: capsuleHeight }}
      />
    </SkeletonGroup>
  )
}
