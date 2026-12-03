"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dices } from "@/components/icons/lucide"
import { AutoResizeTextarea } from "@/components/ui/auto-resize-textarea"
import { type AvatarDraft, BotAvatarPickerDialog } from "@/components/avatar"
import { CharacterCounter } from "@/components/ui/character-counter"
import { BOT_DESCRIPTION_SOFT_MAX, isBotDescriptionLong } from "./bot-identity-limits"
import {
  COMMUNITY_BOT_NAME_MAX,
  COMMUNITY_BOT_DESCRIPTION_MAX,
} from "@ameyateams/shared"

/**
 * Shared Name/Description/Avatar block for the bot create and edit sheets —
 * the frameless treatment mirrors `agent-form-fields.tsx`'s `GeneralFields`
 * (large borderless name input, auto-growing borderless description) so a
 * bot's identity fields read the same way an agent's do, instead of the two
 * bot forms drifting from each other with their own one-off `Input`/`Textarea`
 * styling.
 */
export function BotFormFields({
  avatarDraft,
  onAvatarChange,
  name,
  setName,
  onShuffle,
  description,
  setDescription,
  nameError,
}: {
  avatarDraft: AvatarDraft
  onAvatarChange: (draft: AvatarDraft) => void
  name: string
  setName: (v: string) => void
  onShuffle: () => void
  description: string
  setDescription: (v: string) => void
  nameError?: string
}) {
  const nameOver = name.length > COMMUNITY_BOT_NAME_MAX
  const descriptionOver = description.length > COMMUNITY_BOT_DESCRIPTION_MAX
  const descriptionLong = isBotDescriptionLong(description)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex justify-center pb-3">
        <BotAvatarPickerDialog
          image={avatarDraft.kind === "procedural" ? avatarDraft.image : avatarDraft.previewUrl}
          onChange={onAvatarChange}
        />
      </div>

      {/* Name — large frameless input, matching #agent-name */}
      <div>
        <div className="relative">
          <Input variant="frameless"
            id="bot-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name your bot"
            autoFocus
            aria-invalid={Boolean(nameError) || nameOver}
            aria-describedby={nameError ? "bot-name-error bot-name-counter" : "bot-name-counter"}
            className="w-full border-0 bg-transparent px-0 py-1 text-2xl font-medium leading-[1.2] tracking-tight shadow-none outline-none placeholder:text-muted-foreground/40 placeholder:font-normal focus-visible:ring-0"
          />
          <Button variant="ghost" size="icon"
            type="button"
            onClick={onShuffle}
            aria-label="Randomize name"
            className="absolute inset-y-0 right-0 my-auto size-8 rounded text-muted-foreground/50 transition-colors hover:bg-accent hover:text-foreground"
          >
            <Dices className="size-4" />
          </Button>
        </div>
        <div className="mt-1 flex items-start justify-between gap-2">
          {nameError ? (
            <p id="bot-name-error" className="text-xs text-destructive">
              {nameError}
            </p>
          ) : <span />}
          <CharacterCounter id="bot-name-counter" length={name.length} max={COMMUNITY_BOT_NAME_MAX} />
        </div>
      </div>

      {/* Description — frameless, auto-growing with subtle hover/focus surface */}
      <AutoResizeTextarea
        id="bot-description"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="What is this bot for?"
        rows={1}
        aria-invalid={descriptionOver || undefined}
        aria-describedby={descriptionLong ? "bot-description-counter bot-description-cost" : "bot-description-counter"}
        className="-mx-1.5 w-[calc(100%+0.75rem)] rounded-md border-0 bg-transparent px-1.5 py-1 text-sm text-foreground shadow-none outline-none transition-colors placeholder:text-muted-foreground/60 hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:ring-0"
      />
      <CharacterCounter id="bot-description-counter" length={description.length} max={COMMUNITY_BOT_DESCRIPTION_MAX} className="self-end" />
      {descriptionLong ? (
        <p id="bot-description-cost" data-slot="bot-description-cost-warning" className="self-end text-xs text-warning">
          ⚠ Long descriptions are sent on every bot reply. Keep under {BOT_DESCRIPTION_SOFT_MAX} characters for cheapest token usage.
        </p>
      ) : null}
    </div>
  )
}
