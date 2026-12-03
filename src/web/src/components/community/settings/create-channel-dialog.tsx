"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { EntityIcon } from "../entity-icon"
import { CreateDialogShell } from "./create-dialog-shell"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { onEnterSubmit } from "@/lib/ime"
import { SlugHint } from "./slug-hint"
import { previewSlug } from "@/lib/community/slug-preview"
import { MAX_CHANNEL_NAME_LENGTH, type ChannelType } from "@ameyateams/shared"
import { CharacterCounter } from "@/components/ui/character-counter"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { FieldLabel } from "@/components/ui/field"

// Create / edit Channel dialog. v0.1 supports Text + Forum only. No private toggle.
// Submits { name, type }.
// Pass `initial` to edit an existing channel (prefills + relabels to "Edit Channel").
export function CreateChannelDialog({ category, initial, onClose, onCreate }: {
  category: string
  initial?: { name: string; type: ChannelType }
  onClose: () => void
  onCreate: (channel: { name: string; type: ChannelType }) => void
}) {
  const editing = !!initial
  const [type, setType] = useAtom(useCreateAtom<ChannelType>(initial?.type ?? "text"))
  const [name, setName] = useAtom(useCreateAtom(initial?.name ?? ""))

  const options: { value: ChannelType; label: string; desc: string }[] = [
    { value: "text", label: "Text", desc: "Send messages, images, emoji, and opinions" },
    { value: "forum", label: "Forum", desc: "Create a space for organized discussions" },
  ]

  const namePreview = previewSlug(name)
  const nameOver = name.trim().length > MAX_CHANNEL_NAME_LENGTH
  const submit = () => {
    const trimmed = name.trim()
    if (!namePreview.slug || nameOver) return
    onCreate({ name: trimmed, type })
    onClose()
  }

  return (
    <CreateDialogShell
      onClose={onClose}
      title={`${editing ? "Edit channel" : "New channel"}${category ? ` in ${category}` : ""}`}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
          <Button size="sm" data-testid={tid.createChannelSubmit} onClick={submit} disabled={!namePreview.slug || nameOver}>{editing ? "Save" : "Create Channel"}</Button>
        </>
      }
    >
        <div className="space-y-6 px-5 pb-5 pt-2">
          {/* Channel name = hero: large inline title input, glyph in front. */}
          <div>
            <div className="flex items-center gap-2">
              <EntityIcon kind={type} className="size-6 shrink-0 text-muted-foreground" />
              <Input variant="frameless"
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={onEnterSubmit(submit)}
                placeholder="new-channel"
                autoFocus
                aria-label="Channel name"
                aria-invalid={nameOver || undefined}
                aria-describedby="channel-name-counter"
                className="w-full border-0 bg-transparent p-0 text-[30px] font-medium leading-tight tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground/40 focus-visible:ring-0"
              />
            </div>
            <div className="mt-1 flex items-start justify-between gap-2 pl-8">
              <SlugHint {...namePreview} />
              <CharacterCounter id="channel-name-counter" length={name.trim().length} max={MAX_CHANNEL_NAME_LENGTH} className="shrink-0" />
            </div>
          </div>
          {/* Channel type = secondary: quiet vertical list, selected row tinted + check. */}
          {!editing && (
            <div>
              <div className="mb-1 text-xs text-muted-foreground">Type</div>
              <RadioGroup value={type} onValueChange={(value) => setType(value as ChannelType)} aria-label="Channel type" className="gap-1">
                {options.map((o) => (
                  <FieldLabel
                    key={o.value}
                    data-selected={type === o.value || undefined}
                    className={[
                      "flex w-full items-center gap-3 rounded-lg border p-2 text-left cursor-pointer transition-colors",
                      type === o.value ? "bg-accent" : "hover:bg-accent/40",
                    ].join(" ")}
                  >
                    <RadioGroupItem value={o.value} />
                    <EntityIcon kind={o.value} className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{o.label}</span>
                      <span className="block text-xs text-muted-foreground">{o.desc}</span>
                    </span>
                  </FieldLabel>
                ))}
              </RadioGroup>
            </div>
          )}
        </div>
    </CreateDialogShell>
  )
}
