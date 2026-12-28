"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { Button } from "@/components/ui/button"
import { onEnterSubmit } from "@/lib/ime"
import { CreateDialogShell } from "./create-dialog-shell"
import { PrivateCategoryRow } from "../members/private-category-row"
import { Input } from "@/components/ui/input"

// Create Category dialog — name + private toggle (defaults to public). In a
// private category any member can create a channel, but each channel is visible
// only to its creator + invited members — admins get no visibility bypass. A
// public category's channels are visible to everyone.
export function CreateCategoryDialog({ onClose, onCreate, canTogglePrivate = true }: {
  onClose: () => void
  onCreate: (name: string, opts: { private: boolean }) => void
  canTogglePrivate?: boolean
}) {
  const [name, setName] = useAtom(useCreateAtom(""))
  const [isPrivate, setIsPrivate] = useAtom(useCreateAtom(false))
  const dirty = name.length > 0 || isPrivate
  const submit = () => {
    const trimmed = name.trim()
    if (!trimmed) return
    onCreate(trimmed, { private: isPrivate })
    onClose()
  }
  return (
    <CreateDialogShell
      dirty={dirty}
      onClose={onClose}
      title="New category"
      footer={(requestClose) => (
        <>
          <Button variant="ghost" size="sm" onClick={requestClose}>Cancel</Button>
          <Button size="sm" onClick={submit} disabled={!name.trim()}>Create category</Button>
        </>
      )}
    >
      <div className="space-y-6 px-5 pb-5 pt-2">
        {/* Category name = hero: large inline title input. */}
        <Input variant="frameless"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={onEnterSubmit(submit)}
          placeholder="e.g. Text channels"
          autoFocus
          aria-label="Category name"
          className={[
            "w-full rounded-none border-0 border-b border-transparent bg-transparent p-0",
            "text-3xl font-medium leading-tight tracking-tight shadow-none outline-none",
            "placeholder:font-normal placeholder:text-muted-foreground/40",
            "focus-visible:border-ring focus-visible:ring-0",
          ].join(" ")}
        />
        {canTogglePrivate && (
          <PrivateCategoryRow isPrivate={isPrivate} onToggle={setIsPrivate} />
        )}
      </div>
    </CreateDialogShell>
  )
}
