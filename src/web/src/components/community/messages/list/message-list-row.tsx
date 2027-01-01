import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_messages_list_channel_start } from "#paraglide/messages/community_messages_list_channel_start"
import { community_messages_list_loading_newer } from "#paraglide/messages/community_messages_list_loading_newer"
import { community_messages_list_loading_older } from "#paraglide/messages/community_messages_list_loading_older"
import { community_messages_list_newer_error } from "#paraglide/messages/community_messages_list_newer_error"
import { community_messages_list_older_error } from "#paraglide/messages/community_messages_list_older_error"
import { Button } from "@/components/ui/button"
import { DateDivider, NewDivider } from "../../dividers"
import { EntityIcon } from "../../entity-icon"
import { tid } from "@/lib/community/testids"
import { LazyBotErrorFoldRow as BotErrorFoldRow } from "../message-rich-blocks-lazy"
import { MessageChainFoldRow } from "../message-chain-fold-row"
import { MessageRow } from "../message-row"
import { MutedSystemEventFoldRow, MutedSystemEventRow } from "../muted-system-event"
import { MESSAGE_ROW_VERTICAL_PADDING_PX, type FlatItem } from "@/lib/community/messages/message-list-items"
import type { MessageListController } from "./message-list-controller"
import type { ResolvedMessageListProps } from "./message-list-types"

export function renderMessageListHero(props: ResolvedMessageListProps) {
  return props.hero ?? (
    <>
      <div data-slot="message-list-hero-icon" className="mt-4 mb-2 grid size-12 place-items-center rounded-full bg-muted/60">
        <EntityIcon
          kind={props.kind}
          className={props.kind === "thread" ? "size-5 text-muted-foreground" : "text-xl text-muted-foreground"}
        />
      </div>
      <h2 className="text-2xl font-semibold leading-tight">{props.channel}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {community_messages_list_channel_start()}
      </p>
    </>
  )
}

export function renderMessageListRow(
  item: FlatItem,
  props: ResolvedMessageListProps,
  controller: MessageListController,
) {
  if (item.kind === "leading") {
    if (item.hidden) return null
    return (
      <div className="flow-root" data-message-row-key={item.key}>
        <div className="flex flex-col gap-2 py-4">
          {!props.historyStartKnown ? (
            <div className="flex h-8 items-center justify-center text-xs text-muted-foreground">
              {props.isFetchingOlder ? (
                <span role="status">{community_messages_list_loading_older()}</span>
              ) : props.olderLoadError ? (
                <div role="alert" className="flex items-center gap-2">
                  <span>{community_messages_list_older_error()}</span>
                  <Button variant="outline" size="sm" onClick={controller.retryOlder}>{common_action_retry()}</Button>
                </div>
              ) : null}
            </div>
          ) : renderMessageListHero(props)}
        </div>
      </div>
    )
  }
  if (item.kind === "trailing") {
    return (
      <div className="flow-root py-4" data-message-row-key={item.key}>
        <div className="flex h-8 items-center justify-center text-xs text-muted-foreground">
          {props.isFetchingNewer ? (
            <span role="status">{community_messages_list_loading_newer()}</span>
          ) : props.newerLoadError ? (
            <div role="alert" className="flex items-center gap-2">
              <span>{community_messages_list_newer_error()}</span>
              <Button variant="outline" size="sm" onClick={controller.retryNewer}>{common_action_retry()}</Button>
            </div>
          ) : null}
        </div>
      </div>
    )
  }
  if (item.kind === "divider") {
    return (
      <div className="flow-root py-2 *:my-0" data-message-row-key={item.key} data-message-divider-for={item.messageId}>
        {item.newDivider ? <NewDivider dateLabel={item.dateLabel} /> : <DateDivider label={item.dateLabel!} />}
      </div>
    )
  }
  if (item.kind === "bot_error_fold") {
    return (
      <div
        className="flow-root"
        style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
        data-message-row-key={item.key}
      >
        <BotErrorFoldRow
          count={item.count}
          expanded={item.expanded}
          collapseAll={item.collapseAll}
          dateRangeLabel={item.dateRangeLabel}
          groupId={item.groupId}
          memberIds={item.memberIds}
          onToggleGroup={controller.toggleBotErrorGroup}
        />
      </div>
    )
  }
  if (item.kind === "message_chain_fold") {
    return (
      <div
        className="flow-root"
        style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
        data-message-row-key={item.key}
      >
        <MessageChainFoldRow
          count={item.count}
          expanded={item.expanded}
          participants={item.participants}
          foldedAttachments={item.foldedAttachments}
          selectMode={controller.selectMode}
          replyTo={item.replyTo}
          groupId={item.groupId}
          memberIds={item.memberIds}
          onToggleGroup={controller.toggleMessageChainGroup}
          onJumpTo={controller.jumpTo}
          onPreviewImage={props.onPreviewFoldedImage ?? props.onPreviewImage}
          onPreviewAttachment={props.onPreviewAttachment}
        />
      </div>
    )
  }
  if (item.kind === "private_event_fold") {
    return (
      <div
        className="flow-root"
        style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
        data-message-row-key={item.key}
      >
        <MutedSystemEventFoldRow
          count={item.count}
          expanded={item.expanded}
          collapseAll={item.collapseAll}
          groupId={item.groupId}
          memberGroupIds={item.memberGroupIds}
          onToggleGroup={controller.togglePrivateEventGroup}
        />
      </div>
    )
  }
  if (item.kind === "private_event") {
    return (
      <div
        className="flow-root"
        style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
        data-message-row-key={item.key}
      >
        <MutedSystemEventRow event={item.event} />
      </div>
    )
  }
  const rowPaddingTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  const rowPaddingBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  return (
    <div
      className="relative flow-root"
      style={{ paddingBlock: `${rowPaddingTop}px ${rowPaddingBottom}px` }}
      data-message-row-key={item.key}
      data-chain-role={item.chainRole}
    >
      <div className="relative z-1 flow-root" data-msg-id={item.m.id} data-testid={tid.message(item.m.id)}>
          <MessageRow
            m={item.m}
            bodyKey={item.key}
            chainRole={item.chainRole}
            chainRailPaddingTop={item.chainRole ? rowPaddingTop : undefined}
            chainRailPaddingBottom={item.chainRole ? rowPaddingBottom : undefined}
            hoverCapable={props.hoverCapable}
            viewerUserId={props.viewerUserId}
            onSubmitDecisionCard={
              item.m.decisionCard || (item.m.content?.includes("[alook-ui]") && item.m.attachments?.some((a) => a.kind === "file" && Boolean(a.id)))
                ? props.onSubmitDecisionCard
                : undefined
            }
            liveRespondedUserIds={item.m.decisionCard ? props.replierUserIdsByMessageId?.get(item.m.id) : undefined}
            pinned={props.pinnedIds?.has(item.m.id)}
            highlighted={controller.jumped === item.m.id}
            onOpenThread={props.onOpenThread}
            onOpenProfile={props.onOpenProfile}
            onToggleReactionId={props.onToggleReaction}
            onReactId={props.onReact}
            onReplyId={props.onReply}
            onQuoteBlockId={props.onQuoteBlock}
            mentionText={item.m.authorId
              ? props.resolveAuthorMentionText?.(item.m.authorId) ?? undefined
              : undefined}
            onInsertMentionText={props.onInsertMentionText}
            onPinId={props.onPin}
            onMarkId={props.onMark}
            onCreateThreadId={props.onCreateThread}
            onCopyId={props.onCopy}
            onDeleteId={props.onDelete ? controller.requestDeleteMessage : undefined}
            canModerateDelete={props.canModerateDelete}
            onRetryId={props.onRetry}
            onDismissId={props.onDismiss}
            onJumpToId={controller.jumpTo}
            onPreviewImage={props.onPreviewImage}
            onPreviewAttachment={props.onPreviewAttachment}
            resolveUserName={props.resolveUserName}
            selectMode={controller.selectMode}
            selected={controller.selectedIds.has(item.m.id)}
            onToggleSelectId={controller.onToggleSelectId}
            onEnterSelectId={controller.onEnterSelectId}
            botTask={props.tasksByMessageId?.get(item.m.id)}
            onOpenTask={props.onOpenTask}
            securityBlockNotice={props.resolveMessageSecurityBlockNotice?.(item.m)}
          />
        </div>
    </div>
  )
}
