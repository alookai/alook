"use client"

import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_channels_category_settings } from "#paraglide/messages/community_channels_category_settings"
import { community_settings_category_name_aria } from "#paraglide/messages/community_settings_category_name_aria"
import {
  community_settings_category_name_placeholder,
} from "#paraglide/messages/community_settings_category_name_placeholder"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { Button } from "@/components/ui/button"
import { onEnterSubmit } from "@/lib/ime"
import { CreateDialogShell } from "./create-dialog-shell"
import { PrivateCategoryRow } from "../members/private-category-row"
import { Input } from "@/components/ui/input"

// Category settings dialog — rename only. Privacy (public/private) is fixed at
// creation and can't be changed here: flipping it would silently widen/tighten
// channel visibility. To change privacy, delete the category and recreate it.
// The current privacy is shown read-only for context.
export function CategorySettingsDialog({ name, isPrivate, onClose, onSave }: {
  name: string
  isPrivate: boolean
  onClose: () => void
  onSave: (name: string) => void
}) {
  const [nameDraft, setNameDraft] = useAtom(useCreateAtom(name))
  const trimmedName = nameDraft.trim()
  const dirty = trimmedName !== name.trim()
  const save = () => {
    if (!trimmedName || !dirty) return
    onSave(trimmedName)
    onClose()
  }
  return (
    <CreateDialogShell
      dirty={dirty}
      onClose={onClose}
      title={community_channels_category_settings()}
      footer={(requestClose) => (
        <>
          <Button variant="ghost" size="sm" onClick={requestClose}>
            {common_action_cancel()}
          </Button>
          <Button size="sm" onClick={save} disabled={!trimmedName || !dirty}>
            {tools_codex_save_prefix().trim()}
          </Button>
        </>
      )}
    >
      <div className="space-y-6 px-5 pb-5 pt-2">
        {/* Category name = hero: large inline title input. */}
        <Input variant="frameless"
          value={nameDraft}
          onChange={(e) => setNameDraft(e.target.value)}
          onKeyDown={onEnterSubmit(save)}
          placeholder={community_settings_category_name_placeholder()}
          autoFocus
          aria-label={community_settings_category_name_aria()}
          className={[
            "w-full rounded-none border-0 border-b border-transparent bg-transparent p-0",
            "text-3xl font-medium leading-tight tracking-tight shadow-none outline-none",
            "placeholder:font-normal placeholder:text-muted-foreground/40",
            "focus-visible:border-ring focus-visible:ring-0",
          ].join(" ")}
        />
        {isPrivate && <PrivateCategoryRow isPrivate locked />}
      </div>
    </CreateDialogShell>
  )
}
