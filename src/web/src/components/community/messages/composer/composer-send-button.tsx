import { community_social_profile_send_message } from "#paraglide/messages/community_social_profile_send_message"
import type { ComponentProps, MouseEventHandler } from "react"
import { LoaderCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { SendStrokeRoundedIcon } from "../../../icons/send-stroke-rounded-icon"

export function ComposerSendButton({
  type = "button",
  size = "default",
  testId,
  ariaLabel = community_social_profile_send_message(),
  disabled = false,
  sending = false,
  className,
  onClick,
  ...rest
}: {
  type?: "button" | "submit"
  size?: "default" | "sm"
  testId?: string
  ariaLabel?: string
  disabled?: boolean
  sending?: boolean
  className?: string
  onClick?: MouseEventHandler<HTMLButtonElement>
} & Omit<ComponentProps<typeof Button>, "size" | "type" | "children" | "onClick" | "disabled" | "className">) {
  const isSmall = size === "sm"
  return (
    <Button
      {...rest}
      type={type}
      size={isSmall ? "icon-sm" : "icon"}
      data-testid={testId}
      data-composer-send-size={size}
      className={cn(
        "community-composer-send rounded-full",
        isSmall ? "absolute inset-y-0 right-1 my-auto size-7" : "absolute right-2 bottom-2 size-8",
        className,
      )}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
    >
      <span
        aria-hidden="true"
        data-slot="composer-send-fill"
        className="community-composer-send-fill"
      />
      {sending
        ? <LoaderCircle className={cn("community-composer-send-icon animate-spin motion-reduce:animate-none", isSmall ? "size-3.5" : "size-4")} />
        : <SendStrokeRoundedIcon className={cn("community-composer-send-icon community-composer-send-glyph", isSmall ? "size-4" : "size-5")} />}
    </Button>
  )
}
