"use client"

import { community_social_status_choose_emoji_aria } from "#paraglide/messages/community_social_status_choose_emoji_aria"
import { community_social_status_clear } from "#paraglide/messages/community_social_status_clear"
import { community_social_status_placeholder } from "#paraglide/messages/community_social_status_placeholder"
import { Button } from "@/components/ui/button"
import { isImeConfirming } from "@/lib/ime"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import type React from "react"
import { X } from "@/components/icons/lucide";
import { MAX_STATUS_TEXT_LENGTH } from "@alook/shared"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Input } from "@/components/ui/input"
import { EmojiPickerPopover } from "../messages/emoji-picker"
import { STATUS_PRESETS, getStatusPresetLabel, matchingPreset, hasStatus } from "./status-presets"

export { hasStatus } from "./status-presets"

export function StatusEditor({
  emoji,
  text,
  onChange,
  children,
  side = "bottom",
  align = "start",
}: {
  emoji: string | null
  text: string | null
  onChange: (emoji: string | null, text: string | null) => void
  children: React.ReactNode
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
}) {
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const [draftText, setDraftText] = useAtom(useCreateAtom(text ?? ""))

  const setBoth = (o: boolean) => {
    setOpen(o)
    if (o) setDraftText(text ?? "")
  }

  const draftTextTrimmed = () => draftText.trim().slice(0, MAX_STATUS_TEXT_LENGTH)

  const commitText = () => {
    const trimmed = draftTextTrimmed()
    if (trimmed === (text ?? "")) return
    onChange(emoji, trimmed || null)
  }

  const selectedPreset = matchingPreset(emoji, text)

  return (
    <Popover open={open} onOpenChange={setBoth}>
      <PopoverTrigger render={children as React.ReactElement} />
      <PopoverContent side={side} align={align} className="flex w-64 flex-col gap-3 p-2">
        <div className="space-y-0.5">
          {STATUS_PRESETS.map((preset) => (
            <Button variant="ghost" size="sm"
              key={preset.text}
              onClick={() => { onChange(preset.emoji, preset.text); setBoth(false) }}
              className={[
                "h-auto w-full justify-start gap-2 px-2 py-1.5 text-left text-sm",
                selectedPreset === preset ? "bg-accent" : "",
              ].join(" ")}
            >
              <span className="text-base">{preset.emoji}</span>
              <span>{getStatusPresetLabel(preset.text)}</span>
            </Button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          {/* Commit whatever's currently typed in the draft input alongside the
              emoji override — otherwise picking an emoji before blurring/
              pressing Enter on the text field would silently discard it. */}
          <EmojiPickerPopover side="top" align="start" onPick={(e) => onChange(e, draftTextTrimmed() || null)}>
            <Button variant="ghost" size="icon"
              className="grid size-8 shrink-0 place-items-center rounded-md border border-border text-base hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              aria-label={community_social_status_choose_emoji_aria()}
            >
              {emoji || "🙂"}
            </Button>
          </EmojiPickerPopover>
          <Input
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onBlur={commitText}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || isImeConfirming(e)) return
              commitText()
              setBoth(false)
            }}
            placeholder={community_social_status_placeholder()}
            maxLength={MAX_STATUS_TEXT_LENGTH}
            className="h-8"
          />
        </div>
        {hasStatus(emoji, text) && (
          <Button variant="ghost" size="sm"
            onClick={() => { onChange(null, null); setBoth(false) }}
            className="h-auto justify-start p-0 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none rounded"
          >
            <X className="size-3.5" /> {community_social_status_clear()}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
}
