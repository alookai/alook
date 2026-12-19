import { PlusCircle } from "@/components/icons/lucide"
import { SendStrokeRoundedIcon } from "@/components/icons/send-stroke-rounded-icon"
import { cn } from "@/lib/utils"

export function ComposerStaticShell({
  placeholder,
  showAttach = true,
  className,
}: {
  placeholder: string
  showAttach?: boolean
  className?: string
}) {
  return (
    <div
      aria-hidden="true"
      data-slot="community-composer-base"
      className={cn(
        "pointer-events-none relative rounded-(--community-composer-top-radius) bg-muted shadow-(--e1) ring-1 ring-border/40",
        className,
      )}
    >
      {showAttach ? (
        <div className="relative py-3 pl-12 pr-16 sm:pr-14">
          <div className="relative">
            <div className="max-h-48 min-h-6 text-base chat-input-line-height" />
            <div
              data-slot="composer-placeholder"
              data-placeholder={placeholder}
              data-visible="true"
              className="chat-placeholder-overlay text-base select-none"
            />
          </div>
        </div>
      ) : (
        <div className="py-3 pl-4 pr-16 sm:pr-14">
          <span className="block h-6 w-full truncate text-base leading-6 text-muted-foreground select-none sm:text-sm sm:leading-6">
            {placeholder}
          </span>
        </div>
      )}
      {showAttach && (
        <span className="absolute left-2 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground">
          <PlusCircle className="size-5" />
        </span>
      )}
      <span
        data-composer-send-size="default"
        className="community-composer-send absolute right-2 bottom-2 inline-flex size-8 items-center justify-center rounded-full"
      >
        <span
          data-slot="composer-send-fill"
          className="community-composer-send-fill"
        />
        <SendStrokeRoundedIcon className="community-composer-send-icon community-composer-send-glyph size-5" />
      </span>
    </div>
  )
}
