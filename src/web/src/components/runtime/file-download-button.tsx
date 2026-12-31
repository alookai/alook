"use client"

import {
  common_action_cancel_download_named,
} from "#paraglide/messages/common_action_cancel_download_named"
import { common_action_download_named } from "#paraglide/messages/common_action_download_named"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { toast } from "sonner"
import type { ComponentProps, ReactNode } from "react"
import { fileDownloadStatusText, useFileDownload } from "@/lib/file-download"

export function FileDownloadButton({
  url,
  filename,
  children,
  onClick,
  tooltip,
  ...props
}: Omit<ComponentProps<"button">, "type"> & {
  url: string
  filename: string
  tooltip?: ReactNode
}) {
  const download = useFileDownload({ url, name: filename })
  const hoverCapable = useHoverCapable()
  const message = fileDownloadStatusText(download.state)
  const busy = download.state.status === "downloading"
  const tooltipLabel = message || tooltip
  const hasVisibleTextLabel = typeof children === "string" && children.trim().length > 0
  const button = (
    <Button variant="ghost" size="sm"
      {...props}
      type="button"
      aria-label={
        busy
          ? common_action_cancel_download_named({ filename })
          : props["aria-label"] ?? (
            hasVisibleTextLabel
              ? undefined
              : typeof tooltip === "string"
                ? tooltip
                : common_action_download_named({ filename })
          )
      }
      title={tooltip ? undefined : (message ?? props.title)}
      onClick={event => {
        onClick?.(event)
        if (event.defaultPrevented) return
        if (busy) download.cancel()
        else void download.start((result) => {
          const text = fileDownloadStatusText(result)
          if (result.status === "error") toast.error(text)
          else if (result.status === "saved" || result.status === "started") toast.success(text)
        })
      }}
    >
      {children}
      <span role="status" className="sr-only">{message}</span>
    </Button>
  )

  if (!tooltip || !hoverCapable || !tooltipLabel) return button

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent>{tooltipLabel}</TooltipContent>
    </Tooltip>
  )
}
