"use client"

import { useState, type CSSProperties } from "react"
import * as m from "#paraglide/messages"
import { ArrowUpRight } from "lucide-react";
import { HandAccent } from "@/components/brand/hand-accent"
import { PaperSticker } from "@/components/brand/paper-sticker"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { useNearViewport } from "@/hooks/use-near-viewport"
import { cn } from "@/lib/utils"
import { LANDING_TESTIMONIALS, rankTestimonials, type LandingTestimonial } from "./landing-testimonials-data"
import { useLandingMotionPlayback } from "./use-landing-motion-playback"
import styles from "./landing-testimonials.module.css"

// Sticker placement from the author's name (Gus #2743, #2760): a well-mixed 32-bit hash (FNV-1a plus a
// murmur3 finaliser). Separate seeds keep tint and tilt independent across the author grid.
function nameHash(name: string): number {
  let hash = 0x811c9dc5
  for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193)
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return (hash ^ (hash >>> 16)) >>> 0
}

const STICKER_TINTS = ["#d9e6f7", "#f2e6cc", "#e5eec8", "#f6dccf", "#e6def3", "#d6eee4"] as const

function stickerPlacement(name: string) {
  const hash = nameHash(name)
  // Tilt spreads over ±6.5°, skipping the near-flat band so every sticker reads as hand-placed.
  const unit = nameHash(`tilt:${name}`) / 0xffffffff
  const tilt = (unit < 0.5 ? -1 : 1) * (1.5 + Math.abs(unit * 2 - 1) * 5)
  return {
    tilt: Number(tilt.toFixed(2)),
    tint: STICKER_TINTS[nameHash(`tint:${name}`) % STICKER_TINTS.length],
    jitter: ((hash >>> 20) % 13) - 6,
  }
}

export function TestimonialSticker({
  post,
  loadAvatar = true,
  loopCopy = false,
}: {
  post: LandingTestimonial
  loadAvatar?: boolean
  loopCopy?: boolean
}) {
  const sticker = stickerPlacement(post.name)
  const [imageFailed, setImageFailed] = useState(false)
  const showImage = loadAvatar && Boolean(post.avatar) && !imageFailed
  return (
    <a
      href={post.url}
      target="_blank"
      rel="noopener noreferrer"
      tabIndex={loopCopy ? -1 : undefined}
      className={styles.message}
    >
      <PaperSticker tilt={sticker.tilt} tint={sticker.tint} className={styles.sticker}>
        <span
          data-slot="avatar"
          data-size="lg"
          className={cn(
            "group/avatar relative flex size-10 shrink-0 rounded-full select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten",
            styles.avatar,
          )}
        >
          {showImage ? (
            <img
              data-slot="avatar-image"
              src={post.avatar}
              alt={loopCopy ? "" : post.name}
              width={40}
              height={40}
              loading="lazy"
              decoding="async"
              onError={() => setImageFailed(true)}
              className="aspect-square size-full rounded-full object-cover"
            />
          ) : (
            <span
              data-slot="avatar-fallback"
              className={cn(
                "flex size-full items-center justify-center rounded-full bg-muted text-sm text-muted-foreground",
                styles.avatarFallback,
              )}
            >
              {post.name.slice(0, 2)}
            </span>
          )}
        </span>
        <div className={styles.body}>
          <div className={styles.author}>
            <MessageAuthorLine authorName={post.name} color="currentColor" />
            <ArrowUpRight className={styles.sourceIcon} size={14} aria-hidden="true" />
          </div>
          <span className={styles.handle}>@{post.handle}</span>
          <blockquote lang={post.lang ?? "en"}>{post.quote}</blockquote>
          {!loopCopy && <span className="sr-only">{m.home_testimonials_source_sr()}</span>}
        </div>
      </PaperSticker>
    </a>
  )
}

export function LandingTestimonials({
  testimonials,
}: {
  testimonials?: readonly LandingTestimonial[]
} = {}) {
  const [sectionRef, avatarsReady] = useNearViewport<HTMLElement>("300px 0px")
  const { targetRef: wallRef, isPlaying } = useLandingMotionPlayback<HTMLDivElement>("hidden")
  const posts = testimonials ?? rankTestimonials(LANDING_TESTIMONIALS)
  if (posts.length === 0) return null
  const midpoint = Math.ceil(posts.length / 2)
  const lanes = [posts.slice(0, midpoint), posts.slice(midpoint)].filter((lane) => lane.length > 0)

  return (
    <section ref={sectionRef} id="testimonials" tabIndex={-1} aria-labelledby="testimonials-heading" className={styles.section}>
      <div className={styles.container}>
        <div className={styles.intro}>
          <h2 id="testimonials-heading">
            {m.home_testimonials_heading_prefix()}
            <HandAccent>{m.brand_name()}</HandAccent>
          </h2>
          <p>{m.home_testimonials_subline()}</p>
        </div>
      </div>
      <div ref={wallRef} data-motion-paused={isPlaying ? undefined : "true"} className={`${styles.wall} scrollbar-none`}>
        <div className={styles.wallSurface}>
          {lanes.map((lane, index) => (
            // Each lane repeats once and pans by one copy, so the loop never reverses (Gus #3196).
            <ul className={styles.messages} key={index} style={{ "--lane-count": lane.length } as CSSProperties}>
              {[0, 1].flatMap((copy) => lane.map((post) => {
                const sticker = stickerPlacement(post.name)
                return (
                  <li
                    key={`${copy}:${post.id}`}
                    data-loop-copy={copy ? "" : undefined}
                    aria-hidden={copy ? true : undefined}
                    inert={copy ? true : undefined}
                    style={{ "--sticker-jitter": `${sticker.jitter}px` } as CSSProperties}
                  >
                    <TestimonialSticker post={post} loadAvatar={avatarsReady} loopCopy={Boolean(copy)} />
                  </li>
                )
              }))}
            </ul>
          ))}
        </div>
      </div>
    </section>
  )
}
