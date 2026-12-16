"use client"

import { Fragment, memo, useEffect, useState } from "react"
import type { PiiRedactionSpan } from "@alook/shared"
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
  piiSpans?: readonly PiiRedactionSpan[]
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

type FullPlugins = typeof import("./message-body-full")["default"]
const previewPlugins = { cjk }
let fullPlugins: FullPlugins | null = null
let loadingPlugins: Promise<FullPlugins> | null = null

function loadFullPlugins() {
  return loadingPlugins ??= import("./message-body-full").then((module) => {
    fullPlugins = module.default
    return fullPlugins
  })
}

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
  const [plugins, setPlugins] = useState(() => fullPlugins)
  const [loadError, setLoadError] = useState<unknown>(null)
  useEffect(() => {
    if (!needsFull || plugins) return
    let active = true
    void loadFullPlugins().then(
      (loaded) => { if (active) setPlugins(loaded) },
      (error: unknown) => { if (active) setLoadError(error) },
    )
    return () => { active = false }
  }, [needsFull, plugins])
  if (loadError) throw loadError
  return (
    <MessageBodyView
      {...props}
      plugins={needsFull ? plugins ?? previewPlugins : previewPlugins}
      pendingPlugins={needsFull && !plugins}
    />
  )
}

export const MessageBody = memo(function MessageBody(props: MessageBodyProps) {
  if (!props.streaming && !props.piiSpans?.length && isPlainTextMessageBody(props.text)) {
    return <PlainTextMessageBody text={props.text} />
  }
  return <RichMessageBody {...props} />
})
