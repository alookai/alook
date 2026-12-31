"use client"

import { community_pages_slides_content_aria } from "#paraglide/messages/community_pages_slides_content_aria"
import { community_pages_slides_drop_image } from "#paraglide/messages/community_pages_slides_drop_image"
import { community_pages_slides_label_aria } from "#paraglide/messages/community_pages_slides_label_aria"
import { community_pages_slides_label_placeholder } from "#paraglide/messages/community_pages_slides_label_placeholder"
import {
  community_pages_slides_placeholder_body,
} from "#paraglide/messages/community_pages_slides_placeholder_body"
import {
  community_pages_slides_placeholder_quote,
} from "#paraglide/messages/community_pages_slides_placeholder_quote"
import { community_pages_slides_title_label } from "#paraglide/messages/community_pages_slides_title_label"
import { Fragment, useRef, useState } from "react"
import { parseSlideInline, partitionSlideBlocks, resolveSlideImageSrc, type SlideBlock, type SlideItem } from "@alook/shared/slide-markdown"
import { MessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { useSlideStageScale } from "@/hooks/community/use-slides-stage"
import { tid } from "@/lib/community/testids"
import styles from "./alook-slides.module.css"

const STAGE_W = 960
const STAGE_H = 540

function renderInline(text: string, prefix: string): React.ReactNode {
  return parseSlideInline(text).map((tok, i) => {
    const key = `${prefix}-${i}`
    if (tok.type === "bold") return <strong key={key}>{tok.text}</strong>
    if (tok.type === "italic") return <em key={key}>{tok.text}</em>
    if (tok.type === "code") return <code key={key}>{tok.text}</code>
    if (tok.type === "link") return <MessageExternalLink key={key} href={tok.href}>{tok.text}</MessageExternalLink>
    return <Fragment key={key}>{tok.text}</Fragment>
  })
}

function renderBlocks(blocks: readonly SlideBlock[], assetBaseUrl: string, clicks: boolean, clickStep: number, prefix: string, startStep = 0): React.ReactNode {
  let step = startStep
  return blocks.map((b, i) => {
    const key = `${prefix}-${i}`
    if (b.type === "heading") {
      const content = renderInline(b.text, key)
      return b.level === 1 ? <h1 key={key} className="alook-slide-title">{content}</h1> : b.level === 2 ? <h2 key={key} className="alook-slide-title">{content}</h2> : <h3 key={key}>{content}</h3>
    }
    if (b.type === "paragraph") return <p key={key}>{renderInline(b.text, key)}</p>
    if (b.type === "list") {
      const Tag = b.ordered ? "ol" : "ul"
      return (
        <Tag key={key}>
          {b.items.map((item, j) => (
            <li key={`${key}-${j}`} className="alook-slide-bullet" data-hidden={clicks && ++step > clickStep ? "true" : "false"}>{renderInline(item, `${key}-${j}`)}</li>
          ))}
        </Tag>
      )
    }
    if (b.type === "quote") return <blockquote key={key} className="alook-slide-quote"><p>{renderInline(b.text, key)}</p>{b.attribution && <cite>{b.attribution}</cite>}</blockquote>
    if (b.type === "code") return <pre key={key}><code>{b.code}</code></pre>
    if (b.type === "image") {
      const src = resolveSlideImageSrc(b.src, assetBaseUrl)
      return src ? <figure key={key} className="alook-slide-media"><img src={src} alt={b.alt} loading="lazy" decoding="async" /></figure> : null
    }
    return null
  })
}

function splitEditableHeading(body: string, defaultPrefix: "#" | "##") {
  const normalized = body.replace(/\r\n?/g, "\n")
  const match = /^(#{1,2})\s+([^\n]*)(?:\n+)?([\s\S]*)$/.exec(normalized.trimStart())
  return match
    ? { prefix: match[1] as "#" | "##", title: match[2] ?? "", rest: match[3] ?? "" }
    : { prefix: defaultPrefix, title: "", rest: normalized }
}

function joinEditableHeading(prefix: "#" | "##", title: string, rest: string): string {
  const cleanRest = rest.replace(/^\n+/, "")
  if (!title.trim()) return cleanRest
  return cleanRest ? `${prefix} ${title}\n\n${cleanRest}` : `${prefix} ${title}`
}

function SlideContent({ slide, assetBaseUrl, clickStep, editable, onChangeSlide }: {
  slide: SlideItem; assetBaseUrl: string; clickStep: number; editable?: boolean; onChangeSlide?: (patch: Partial<SlideItem>) => void
}) {
  if (editable && onChangeSlide) {
    const isQuote = slide.layout === "quote"
    const { prefix, title, rest } = splitEditableHeading(slide.body, slide.layout === "cover" ? "#" : "##")
    return (
      <div className={styles.inlineEditor}>
        <input
          type="text"
          value={slide.kicker ?? ""}
          onChange={(e) => onChangeSlide({ kicker: e.target.value || undefined })}
          placeholder={community_pages_slides_label_placeholder()}
          aria-label={community_pages_slides_label_aria()}
          className={`${styles.inlineKicker} alook-slide-kicker`}
        />
        {!isQuote && (
          <input
            type="text"
            value={title}
            onChange={(e) => onChangeSlide({ body: joinEditableHeading(prefix, e.target.value, rest) })}
            placeholder={community_pages_slides_title_label()}
            aria-label={community_pages_slides_title_label()}
            className={`${styles.inlineTitle} alook-slide-title`}
          />
        )}
        <textarea
          value={isQuote ? slide.body : rest}
          onChange={(e) => {
            const nextBody = isQuote ? e.target.value : joinEditableHeading(prefix, title, e.target.value)
            onChangeSlide({ body: nextBody })
          }}
          placeholder={
            isQuote
              ? community_pages_slides_placeholder_quote()
              : community_pages_slides_placeholder_body()
          }
          aria-label={community_pages_slides_content_aria()}
          className={styles.inlineBody}
        />
      </div>
    )
  }

  const part = partitionSlideBlocks(slide)
  const kickerEl = slide.kicker ? <div className="alook-slide-kicker">{slide.kicker}</div> : null
  if (part.kind === "split") {
    return (
      <div className="alook-slide-split">
        <div>{kickerEl}{renderBlocks(part.copy, assetBaseUrl, slide.clicks, clickStep, "st")}</div>
        <div className="alook-slide-media">
          {part.image
            ? renderBlocks([part.image], assetBaseUrl, false, 0, "sm")
            : <div className="flex h-64 w-full items-center justify-center rounded-xl border border-dashed border-current/20 text-sm opacity-50">{community_pages_slides_drop_image()}</div>}
        </div>
      </div>
    )
  }
  if (part.kind === "two-col") {
    return (
      <div className="alook-slide-body">
        {kickerEl}
        {renderBlocks(part.head, assetBaseUrl, false, 0, "th")}
        <div className="alook-slide-cols">
          <div className="alook-slide-col">{renderBlocks(part.left, assetBaseUrl, slide.clicks, clickStep, "tl", 0)}</div>
          <div className="alook-slide-col">{renderBlocks(part.right, assetBaseUrl, slide.clicks, clickStep, "tr", part.leftClicks)}</div>
        </div>
      </div>
    )
  }
  return <div className="alook-slide-body">{kickerEl}{renderBlocks(part.blocks, assetBaseUrl, slide.clicks, clickStep, "sb")}</div>
}

function SlideCanvas({ slide, deckAccent, scale, dragOver, pointerNone, onDragOver, onDragLeave, onDrop, children }: {
  slide: SlideItem; deckAccent?: string; scale: number; dragOver?: boolean; pointerNone?: boolean
  onDragOver?: React.DragEventHandler<HTMLDivElement>; onDragLeave?: React.DragEventHandler<HTMLDivElement>; onDrop?: React.DragEventHandler<HTMLDivElement>
  children: React.ReactNode
}) {
  const accent = slide.accent ?? deckAccent
  const customClass = slide.classNames?.join(" ") ?? ""
  return (
    <div
      className={`${styles.stageCanvas} alook-slide-canvas${customClass ? ` ${customClass}` : ""}`}
      data-layout={slide.layout}
      data-tone={slide.tone}
      data-slide-class={customClass || undefined}
      data-drag-over={dragOver !== undefined ? (dragOver ? "true" : "false") : undefined}
      style={{ transform: `scale(${scale})`, ...(pointerNone ? { pointerEvents: "none" as const } : {}), ...(accent ? ({ "--slide-accent": accent } as React.CSSProperties) : {}) }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {children}
    </div>
  )
}

export function SlideStage({ slide, deckAccent, assetBaseUrl, clickStep, editable, onChangeSlide, onDropImage }: {
  slide: SlideItem; deckAccent?: string; assetBaseUrl: string; clickStep: number; editable?: boolean
  onChangeSlide?: (patch: Partial<SlideItem>) => void; onDropImage?: (file: File) => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const scale = useSlideStageScale(viewportRef, STAGE_W, STAGE_H)
  const [dragOver, setDragOver] = useState(false)

  return (
    <div ref={viewportRef} className={styles.stageViewport}>
      <div className={`${styles.stageBox} alook-slide-card`} style={{ width: Math.round(STAGE_W * scale), height: Math.round(STAGE_H * scale) }} data-testid={tid.slidesStage}>
        <SlideCanvas
          slide={slide}
          deckAccent={deckAccent}
          scale={scale}
          dragOver={dragOver}
          onDragOver={(e) => { if (editable && onDropImage) { e.preventDefault(); setDragOver(true) } }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            setDragOver(false)
            const file = editable && onDropImage ? e.dataTransfer.files?.[0] : undefined
            if (file && file.type.startsWith("image/")) { e.preventDefault(); onDropImage?.(file) }
          }}
        >
          <SlideContent slide={slide} assetBaseUrl={assetBaseUrl} clickStep={clickStep} editable={editable} onChangeSlide={onChangeSlide} />
        </SlideCanvas>
      </div>
    </div>
  )
}

export function SlideThumb({ slide, deckAccent, assetBaseUrl, width = 120 }: { slide: SlideItem; deckAccent?: string; assetBaseUrl: string; width?: number }) {
  const scale = width / STAGE_W
  return (
    <div className="alook-slide-card relative overflow-hidden rounded-md border border-border" style={{ width, height: Math.round(STAGE_H * scale) }} aria-hidden="true">
      <SlideCanvas slide={slide} deckAccent={deckAccent} scale={scale} pointerNone>
        <SlideContent slide={slide} assetBaseUrl={assetBaseUrl} clickStep={99} />
      </SlideCanvas>
    </div>
  )
}
