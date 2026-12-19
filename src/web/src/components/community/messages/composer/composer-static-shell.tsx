import { PlusCircle, Sticker } from "@/components/icons/lucide"
import { SendStrokeRoundedIcon } from "@/components/icons/send-stroke-rounded-icon"
import { cn } from "@/lib/utils"

export function ComposerStaticShell({
  placeholder,
  variant = "chat",
  showAttach = variant !== "inline",
  showMemes = false,
  showSend = variant !== "forumThreadBody",
  inert = true,
  inputTestId,
  className,
}: {
  placeholder?: string
  variant?: "chat" | "inline" | "forumThreadBody"
  showAttach?: boolean
  showMemes?: boolean
  showSend?: boolean
  inert?: boolean
  inputTestId?: string
  className?: string
}) {
  const isForumThreadBody = variant === "forumThreadBody"
  const isInline = variant === "inline"
  const renderAttach = showAttach && !isInline
  const renderMemes = showMemes && renderAttach && variant === "chat"
  const renderSend = showSend && !isForumThreadBody

  return (
    <div
      aria-hidden={inert ? "true" : undefined}
      data-slot="community-composer-base"
      className={cn(
        inert ? "pointer-events-none" : "pointer-events-auto",
        "relative rounded-(--community-composer-top-radius)",
        isForumThreadBody
          ? "bg-transparent ring-0"
          : "bg-muted shadow-(--e1) ring-1 ring-border/40",
        className,
      )}
    >
      {isInline ? (
        <div className="py-3 pl-4 pr-16 sm:pr-14">
          <span className="block h-6 w-full truncate text-base leading-6 text-muted-foreground select-none sm:text-sm sm:leading-6">
            {placeholder}
          </span>
        </div>
      ) : (
        <div
          data-alook={inert ? undefined : "composer"}
          data-testid={inputTestId}
          className={cn(
            "chat-composer relative py-3",
            isForumThreadBody
              ? "px-2"
              : renderSend
                ? (renderMemes ? "pl-12 pr-25 sm:pr-24" : "pl-12 pr-16 sm:pr-14")
                : "px-12",
          )}
        >
          <div className="relative">
            <div className={cn(isForumThreadBody ? "max-h-60" : "max-h-48", "min-h-6 text-base chat-input-line-height outline-none")} />
            {placeholder && (
              <div
                aria-hidden="true"
                data-slot="composer-placeholder"
                data-placeholder={placeholder}
                data-visible="true"
                className="chat-placeholder-overlay text-base select-none"
              />
            )}
          </div>
        </div>
      )}
      {renderAttach && (
        <span
          aria-hidden="true"
          data-slot="button"
          data-variant="ghost"
          className="absolute left-2 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground"
        >
          <PlusCircle className="size-5" />
        </span>
      )}
      {renderMemes && (
        <span
          aria-hidden="true"
          data-slot="button"
          data-variant="ghost"
          className="absolute right-12 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground sm:right-11"
        >
          <Sticker className="size-5" />
        </span>
      )}
      {renderSend && (
        <span
          aria-hidden="true"
          data-slot="button"
          data-variant="default"
          data-composer-send-size="default"
          className="community-composer-send absolute right-2 bottom-2 inline-flex size-8 items-center justify-center rounded-full"
        >
          <span
            data-slot="composer-send-fill"
            className="community-composer-send-fill"
          />
          <SendStrokeRoundedIcon className="community-composer-send-icon community-composer-send-glyph size-5" />
        </span>
      )}
    </div>
  )
}
