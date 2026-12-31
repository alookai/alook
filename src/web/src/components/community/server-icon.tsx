"use client"

import { SeededBackdrop } from "@/components/avatar"
import { RemoteIdentityImage } from "@/components/remote-image/remote-image"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { isCjkBrandInitial } from "@/lib/brand-cjk-font"
import { cn } from "@/lib/utils"

// The one server icon/avatar. A custom uploaded `icon` shows as a cropped
// image; otherwise the fallback is a seeded native backdrop + the server's
// initial in the brand font (white, subtle shadow + text-stroke). This is the
// canonical treatment the server rail uses — Settings, the invite card, and
// anywhere else that shows a server MUST route through here so the fallback
// never diverges into a flat colored box again.
//
// `seed` should be the stable server id so the backdrop never shifts on rename. `size` sets the box;
// `rounded`/`className` let callers tune the corner + framing per surface.
export function ServerIcon({
  id,
  name,
  initial,
  icon,
  size = 40,
  fluid = false,
  fontSize,
  decorativeInitial = false,
  className,
  title,
  "data-rail-drag-preview": railDragPreview,
}: {
  id: string
  name: string
  initial: string
  icon?: string | null
  size?: number
  fluid?: boolean
  fontSize?: number
  decorativeInitial?: boolean
  className?: string
  title?: string
  "data-rail-drag-preview"?: boolean | ""
}) {
  const cjkInitial = isCjkBrandInitial(initial)
  useBrandCjkFont(icon ? undefined : initial)
  const initialClass = cjkInitial
    ? "leading-none"
    : cn("[-webkit-text-stroke:0.5px_currentColor]", size >= 16 && "-translate-x-0.5")

  return (
    <div
      data-slot="server-icon"
      className={cn(
        "relative grid place-items-center overflow-hidden rounded-xl font-brand font-bold",
        icon ? "bg-secondary text-foreground" : "text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.35)]",
        className,
      )}
      style={
        fluid
          ? fontSize !== undefined ? { fontSize } : undefined
          : { width: size, height: size, fontSize: fontSize ?? Math.round(size * 0.5) }
      }
      role="img"
      aria-label={name}
      title={title}
      data-rail-drag-preview={railDragPreview}
    >
      {icon ? (
        <RemoteIdentityImage
          identityKey={id ? `server:${id}` : undefined}
          src={icon}
          alt=""
          className="rounded-[inherit]"
          placeholderClassName="rounded-[inherit]"
        />
      ) : (
        <>
          <SeededBackdrop seed={id} />
          {decorativeInitial ? (
            <span
              data-initial={initial}
              className={cn(
                "relative after:content-[attr(data-initial)]",
                initialClass,
              )}
            />
          ) : (
            <span
              className={cn("relative", initialClass)}
            >
              {initial}
            </span>
          )}
        </>
      )}
    </div>
  )
}
