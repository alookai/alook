"use client"

import { createPreloadableResource } from "@/lib/preloadable-lazy"
import { Fragment, memo } from "react"
import { useSelector } from "@tanstack/react-store"
import { Button } from "@/components/ui/button"
import { businessSchemaLifecycle, reloadForLatestDocument } from "@/lib/business-schema-lifecycle"
import { WEB_BUILD_ID } from "@/lib/web-build"
import { cjk } from "@/lib/streamdown-cjk"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import type { OpenProfile } from "../../social/profile-types"
import type { MessagePerspective } from "../message-presentation-types"
import { MessageBodyView } from "./message-body-view"

import type { Attachment } from "@/lib/community/models/message"

type MessageBodyProps = {
  messageId?: string
  authorId?: string
  attachments?: readonly Attachment[]
  text: string
  streaming?: boolean
  onOpenProfile?: OpenProfile
  perspective?: MessagePerspective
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

function PlainTextMessageBody({ text }: { text: string }) {
  const lines = text.includes("\n") ? text.split("\n") : null
  return (
    <div
      data-community-message-body
      data-message-body-mode="plain"
      className="markdown markdown-chat flex flex-col gap-2 wrap-anywhere select-text text-[15px] leading-snug text-foreground"
    >
      <div className="message-markdown-blocks flex flex-col gap-2 space-y-0">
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
  const availableBuildId = useSelector(businessSchemaLifecycle, state => state.availableBuildId)
  const failed = !plugins && phase === "failed"
  const updateAvailable = failed && Boolean(availableBuildId && availableBuildId !== WEB_BUILD_ID)
  return <>
    <MessageBodyView
      {...props}
      plugins={needsFull ? plugins ?? previewPlugins : previewPlugins}
      pendingPlugins={needsFull && !plugins && !failed}
    />
    {needsFull && !plugins && phase === "slow" && <span role="status" className="text-xs text-muted-foreground">Still loading formatting…</span>}
    {needsFull && failed && (
      <div role="alert" className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
        {updateAvailable ? "A newer version is available." : "Some formatting couldn’t load."}
        {updateAvailable ? (
          <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => { void reloadForLatestDocument() }}>Reload</Button>
        ) : (
          <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" aria-label="Retry formatting" onClick={retry}>Try again</Button>
        )}
      </div>
    )}
  </>
}

export const MessageBody = memo(function MessageBody(props: MessageBodyProps) {
  if (!props.streaming && isPlainTextMessageBody(props.text)) {
    return <PlainTextMessageBody text={props.text} />
  }
  return <RichMessageBody {...props} />
})
