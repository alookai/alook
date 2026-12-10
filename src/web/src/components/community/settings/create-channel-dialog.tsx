"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { Lock } from "@/components/icons/lucide"
import { EntityIcon } from "../entity-icon"
import { CreateDialogShell } from "./create-dialog-shell"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { onEnterSubmit } from "@/lib/ime"
import { SlugHint } from "./slug-hint"
import { previewSlug } from "@/lib/community/channels/slug-preview"
import type { ChannelPostingPolicy, ChannelType } from "@alook/shared"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"

// Create / edit Channel dialog. v0.1 supports Text + Forum only. No private toggle.
// Submits { name, type, postingPolicy }.
// Pass `initial` to edit an existing channel (prefills + relabels to "Edit Channel").
export function CreateChannelDialog({ category, initial, canEditPostingPolicy = false, onClose, onCreate }: {
  category: string
  initial?: { name: string; type: ChannelType; postingPolicy?: ChannelPostingPolicy }
  canEditPostingPolicy?: boolean
  onClose: () => void
  onCreate: (channel: { name: string; type: ChannelType; postingPolicy?: ChannelPostingPolicy }) => void
}) {
  const editing = !!initial
  const initialType: ChannelType = initial?.type ?? "text"
  const initialName = initial?.name ?? ""
  const initialPostingPolicy: ChannelPostingPolicy = initial?.postingPolicy ?? "everyone"
  const [type, setType] = useAtom(useCreateAtom<ChannelType>(initialType))
  const [name, setName] = useAtom(useCreateAtom(initialName))
  const [postingPolicy, setPostingPolicy] = useAtom(useCreateAtom<ChannelPostingPolicy>(initialPostingPolicy))
  const trimmedName = name.trim()
  const dirty = editing
    ? trimmedName !== initialName.trim() || (canEditPostingPolicy && postingPolicy !== initialPostingPolicy)
    : name !== initialName || type !== initialType || (canEditPostingPolicy && postingPolicy !== initialPostingPolicy)

  const options: { value: ChannelType; label: string; desc: string }[] = [
    { value: "text", label: "Text", desc: "Send messages, images, emoji, and opinions" },
    { value: "forum", label: "Forum", desc: "Create a space for organized discussions" },
  ]

  const namePreview = previewSlug(name)
  const submit = () => {
    if (!namePreview.slug || (editing && !dirty)) return
    onCreate({
      name: trimmedName,
      type,
      ...(canEditPostingPolicy ? { postingPolicy } : {}),
    })
    onClose()
  }

  return (
    <CreateDialogShell
      dirty={dirty}
      onClose={onClose}
      title={`${editing ? "Edit channel" : "New channel"}${category ? ` in ${category}` : ""}`}
      footer={(requestClose) => (
        <>
          <Button variant="ghost" size="sm" onClick={requestClose}>Cancel</Button>
          <Button size="sm" data-testid={tid.createChannelSubmit} onClick={submit} disabled={!namePreview.slug || (editing && !dirty)}>{editing ? "Save" : "Create Channel"}</Button>
        </>
      )}
    >
        <div className="space-y-4 px-5 pb-5 pt-2">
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
                className="w-full rounded-none border-0 border-b border-transparent bg-transparent p-0 text-[30px] font-medium leading-tight tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground/40 focus-visible:border-ring focus-visible:ring-0"
              />
            </div>
            <div className="mt-1 pl-8">
              <SlugHint {...namePreview} />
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
          {canEditPostingPolicy && (
            <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">Read-only</div>
                  <div className="truncate text-xs text-muted-foreground">
                    Only admins and allowed posters can post
                  </div>
                </div>
              </div>
              <Switch
                data-testid={tid.channelReadOnlySwitch}
                aria-label="Read-only channel"
                checked={postingPolicy === "admins_only"}
                onCheckedChange={(checked) => setPostingPolicy(checked ? "admins_only" : "everyone")}
              />
            </div>
          )}
        </div>
    </CreateDialogShell>
  )
}
