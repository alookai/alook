"use client"

import { useState } from "react"
import {
  COMMUNITY_MACHINE_DESCRIPTION_MAX,
  COMMUNITY_MACHINE_NICKNAME_MAX,
  type CommunityMachineIdentityPatch,
} from "@ameyateams/shared"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { InputWithCounter } from "@/components/ui/input-with-counter"
import { TextareaWithCounter } from "@/components/ui/textarea-with-counter"
import { machineName } from "@/lib/community/machine-name"
import { tid } from "@/lib/community/testids"

export type MachineIdentityDraft = { nickname: string; description: string }

export function machineIdentityDraft(machine: Pick<MachineSummary, "nickname" | "description"> | null | undefined): MachineIdentityDraft {
  return { nickname: machine?.nickname ?? "", description: machine?.description ?? "" }
}

export function machineIdentityPatch(draft: MachineIdentityDraft): CommunityMachineIdentityPatch {
  return { nickname: draft.nickname.trim() || null, description: draft.description.trim() || null }
}

export function isMachineIdentityDraftValid(draft: MachineIdentityDraft): boolean {
  return draft.nickname.length <= COMMUNITY_MACHINE_NICKNAME_MAX && draft.description.length <= COMMUNITY_MACHINE_DESCRIPTION_MAX
}

export function PairedFrom({ path, className }: { path: string; className?: string }) {
  return (
    <p className={className ?? "truncate text-xs text-muted-foreground"} title={path}>
      Paired from <span className="font-mono">{path}</span>
    </p>
  )
}

export function MachineIdentityFields({ idPrefix, draft, onChange, hostname, workingDirectory }: {
  idPrefix: string
  draft: MachineIdentityDraft
  onChange: (draft: MachineIdentityDraft) => void
  hostname?: string
  workingDirectory?: string | null
}) {
  return (
    <div className="flex flex-col gap-4">
      <InputWithCounter
        id={`${idPrefix}-nickname`}
        label="Nickname"
        value={draft.nickname}
        onChange={(nickname) => onChange({ ...draft, nickname })}
        maxLength={COMMUNITY_MACHINE_NICKNAME_MAX}
        placeholder={hostname || "billing-api"}
        autoComplete="off"
      />
      <TextareaWithCounter
        id={`${idPrefix}-description`}
        label="Description"
        value={draft.description}
        onChange={(description) => onChange({ ...draft, description })}
        maxLength={COMMUNITY_MACHINE_DESCRIPTION_MAX}
        placeholder="What runs here"
        rows={2}
      />
      {workingDirectory ? <PairedFrom path={workingDirectory} className="text-xs text-muted-foreground break-all" /> : null}
    </div>
  )
}

export function findPairingDuplicate(machine: MachineSummary, machines: readonly MachineSummary[]): MachineSummary | null {
  if (!machine.workingDirectory) return null
  return machines.find((other) => other.id !== machine.id
    && other.workingDirectory === machine.workingDirectory
    && other.hostname === machine.hostname) ?? null
}

export function PairedMachineIdentity({ machine, duplicate, saving, onSave, onDeleteDuplicate }: {
  machine: MachineSummary
  duplicate: MachineSummary | null
  saving: boolean
  onSave: (machine: MachineSummary, patch: CommunityMachineIdentityPatch) => Promise<boolean>
  onDeleteDuplicate: (machine: MachineSummary) => void
}) {
  const [draft, setDraft] = useState<MachineIdentityDraft>(() => machineIdentityDraft(machine))
  const [savedDraft, setSavedDraft] = useState<MachineIdentityDraft | null>(null)
  const [duplicateDismissed, setDuplicateDismissed] = useState(false)
  const valid = isMachineIdentityDraftValid(draft)
  const unchanged = savedDraft !== null && savedDraft.nickname === draft.nickname && savedDraft.description === draft.description
  return (
    <section className="flex flex-col gap-4" aria-labelledby="paired-machine-identity-heading">
      <h3 id="paired-machine-identity-heading" className="font-heading text-sm font-medium leading-tight tracking-[-0.015em] text-foreground">
        Name this machine
      </h3>
      {duplicate && !duplicateDismissed ? (
        <div data-testid={tid.machineDuplicateNotice} role="status" className="flex flex-col gap-2 rounded-md border border-warning/30 bg-warning-tint p-4 text-sm text-foreground">
          <p>
            <span className="font-medium">{machineName(duplicate)}</span> was also paired from this folder on {machine.hostname || "this computer"}.
            Keep both, or delete the older entry. To keep a machine’s bots, use Reconnect on it instead of pairing again.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setDuplicateDismissed(true)}>Keep both</Button>
            <Button type="button" size="sm" variant="destructive" onClick={() => onDeleteDuplicate(duplicate)}>Delete older entry</Button>
          </div>
        </div>
      ) : null}
      <form
        className="flex flex-col gap-4"
        onSubmit={async (event) => {
          event.preventDefault()
          if (!valid || saving) return
          const submitted = draft
          if (await onSave(machine, machineIdentityPatch(submitted))) setSavedDraft(submitted)
        }}
      >
        <MachineIdentityFields
          idPrefix="paired-machine"
          draft={draft}
          onChange={setDraft}
          hostname={machine.hostname}
          workingDirectory={machine.workingDirectory}
        />
        <Button type="submit" variant="secondary" className="self-end" disabled={!valid || saving || unchanged}>
          {saving ? "Saving…" : unchanged ? "Saved" : "Save name"}
        </Button>
      </form>
    </section>
  )
}

export function MachineRenameDialog({ machine, saving, onOpenChange, onSave }: {
  machine: MachineSummary | null
  saving: boolean
  onOpenChange: (open: boolean) => void
  onSave: (machine: MachineSummary, patch: CommunityMachineIdentityPatch) => void
}) {
  return (
    <Dialog open={Boolean(machine)} onOpenChange={onOpenChange}>
      <DialogContent>
        {machine ? (
          <MachineRenameForm key={machine.id} machine={machine} saving={saving} onCancel={() => onOpenChange(false)} onSave={onSave} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function MachineRenameForm({ machine, saving, onCancel, onSave }: {
  machine: MachineSummary
  saving: boolean
  onCancel: () => void
  onSave: (machine: MachineSummary, patch: CommunityMachineIdentityPatch) => void
}) {
  const [draft, setDraft] = useState<MachineIdentityDraft>(() => machineIdentityDraft(machine))
  const valid = isMachineIdentityDraftValid(draft)
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (valid && !saving) onSave(machine, machineIdentityPatch(draft))
      }}
    >
      <DialogHeader>
        <DialogTitle>Rename {machineName(machine)}</DialogTitle>
        <DialogDescription>
          {machine.hostname ? `Shown instead of ${machine.hostname}. Leave the nickname empty to use the hostname.` : "Leave the nickname empty to use the hostname."}
        </DialogDescription>
      </DialogHeader>
      <MachineIdentityFields
        idPrefix="machine-rename"
        draft={draft}
        onChange={setDraft}
        hostname={machine.hostname}
        workingDirectory={machine.workingDirectory}
      />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
        <Button type="submit" data-testid={tid.machineRenameSave} disabled={!valid || saving}>
          {saving ? "Saving…" : "Save machine"}
        </Button>
      </DialogFooter>
    </form>
  )
}
