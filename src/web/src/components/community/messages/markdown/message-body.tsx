"use client"

import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { community_messages_markdown_format_error } from "#paraglide/messages/community_messages_markdown_format_error"
import { community_messages_markdown_loading } from "#paraglide/messages/community_messages_markdown_loading"
import { community_messages_markdown_retry_aria } from "#paraglide/messages/community_messages_markdown_retry_aria"
import { createPreloadableResource } from "@/lib/preloadable-lazy"
import { Fragment, memo } from "react"
import { Button } from "@/components/ui/button"
import { cjk } from "@/lib/streamdown-cjk"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { cn } from "@/lib/utils"
import type { OpenProfile } from "../../social/profile-types"
import type { MessagePerspective } from "../message-presentation-types"
import { MessageBodyView } from "./message-body-view"

import type { Attachment } from "@/lib/community/models/message"
import type { DecisionCardSubmitHandler } from "../decision-card"

type MessageBodyProps = {
  messageId?: string
  authorId?: string
  viewerUserId?: string
  attachments?: readonly Attachment[]
  text: string
  streaming?: boolean
  onOpenProfile?: OpenProfile
  onSubmitReply?: DecisionCardSubmitHandler
  perspective?: MessagePerspective
  className?: string
}

const PLAIN_TEXT_DISALLOWED = /[*_`~[\]<>\\|@$#/&]|\r|\n\n|(?:^|\n)(?:[ \t]|[+\-=](?:\s|[+\-=]|$)|\d+[.)]\s)|\bwww\.|(?:https?|mailto|tel|file|xmpp):/i
const FULL_PLUGINS_REQUIRED = /\$\$|\\\(|\\\[|(?<![\\$])\$(?!\s)[^$\n]+?(?<!\s)\$|(?:`{3,}|~{3,})[ \t]*mermaid\b/i

export function isPlainTextMessageBody(text: string): boolean {
  return text.length > 0 && !PLAIN_TEXT_DISALLOWED.test(text)
}

export function needsFullMessageBodyPlugins(text: string): boolean {
  return FULL_PLUGINS_REQUIRED.test(text)
}

const previewPlugins = { cjk }
const fullPlugins = createPreloadableResource(() => import("./message-body-full").then(module => module.default))

function PlainTextMessageBody({ text, className }: { text: string; className?: string }) {
  const lines = text.includes("\n") ? text.split("\n") : null
  return (
    <div
      data-community-message-body
      data-message-body-mode="plain"
      className={cn(
        "markdown markdown-chat wrap-anywhere select-text text-base text-foreground",
        className,
      )}
    >
      <div className="message-markdown-blocks">
        <p>
          {lines
            ? lines.map((line, index) => (
                <Fragment key={index}>
                  {index > 0 && <br />}
                  {line}
                </Fragment>
              ))
            : text}
        </p>
      </div>
    </div>
  )
}

function RichMessageBody(props: MessageBodyProps) {
  const preview = useCommunityPreviewNavigation()
  const needsFull = !preview && needsFullMessageBodyPlugins(props.text)
  const { value: plugins, phase, retry } = fullPlugins.useResource(needsFull)
  const failed = !plugins && phase === "failed"
  return <>
    <MessageBodyView
      {...props}
      plugins={needsFull ? plugins ?? previewPlugins : previewPlugins}
      pendingPlugins={needsFull && !plugins && !failed}
    />
    {needsFull && !plugins && phase === "slow" && (
      <span role="status" className="text-xs text-muted-foreground">
        {community_messages_markdown_loading()}
      </span>
    )}
    {needsFull && failed && (
      <div role="alert" className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
        <span>{community_messages_markdown_format_error()}</span>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto px-0 text-xs"
          aria-label={community_messages_markdown_retry_aria()}
          onClick={retry}
        >
          {common_action_try_again()}
        </Button>
      </div>
    )}
  </>
}

export const MessageBody = memo(function MessageBody(props: MessageBodyProps) {
  if (!props.streaming && isPlainTextMessageBody(props.text)) {
    return <PlainTextMessageBody text={props.text} className={props.className} />
  }
  return <RichMessageBody {...props} />
})
