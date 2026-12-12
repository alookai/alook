"use client"

import { useContext, useState, type SyntheticEvent } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { isPresenceOnline, WORK_CWD_MAX_LENGTH, WORK_PROJECT_NAME_MAX_LENGTH, type WorkProjectSummary } from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { FolderOpen, FolderPlus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { PresenceStatus } from "@/components/community/presence-status"
import { useLocalBridgeStatus, usePickWorkDirectorySupported, useWorkDirectoryPicker } from "@/hooks/community/use-work-local-win"
import { checkWorkProjectCwd, useCreateWorkProject } from "@/hooks/community/use-work-threads"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { isLocalWorkThread } from "@/lib/community/notifications/desktop-local-work-bridge"
import type { MachineSummary } from "@/hooks/community/use-machines"

function inferProjectName(cwd: string): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, "")
  return !cleaned || cleaned === "~" ? "workspace" : cleaned.split(/[\\/]/).at(-1) || "workspace"
}

export function AddWorkProjectDialog({ open, onOpenChange, machines, currentUserId, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; machines: readonly MachineSummary[]; currentUserId?: string | null; onCreated?: (project: WorkProjectSummary) => void
}) {
  const queryClient = useContext(QueryClientContext)
  const resolvedUserId = currentUserId ?? (queryClient ? getCommunityDbRegistry(queryClient)?.accountId : null) ?? null
  const [machineId, setMachineId] = useState(() => machines.find((m) => isPresenceOnline(m.status))?.id ?? machines[0]?.id ?? "")
  const [cwd, setCwd] = useState("")
  const [name, setName] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const createProject = useCreateWorkProject()
  const localBridge = useLocalBridgeStatus()
  const pickDirectorySupported = usePickWorkDirectorySupported()
  const selectedMachine = machines.find((m) => m.id === machineId) ?? machines[0]
  const effectiveMachineId = selectedMachine?.id ?? ""
  const { pickingDirectory, pickDirectory, invalidatePick } = useWorkDirectoryPicker(open, effectiveMachineId)
  const showBrowseButton =
    isTauri()
    && isDesktop()
    && pickDirectorySupported
    && isLocalWorkThread(localBridge, effectiveMachineId, resolvedUserId)

  const handleBrowseDirectory = async () => {
    if (pickingDirectory || submitting || createProject.isPending) return
    const selected = await pickDirectory({
      defaultPath: cwd.trim() || undefined,
      title: "Select project directory",
    })
    if (selected) {
      setCwd(selected)
      setError(null)
    }
  }

  const handleSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pickingDirectory || submitting || createProject.isPending) return
    const trimmedCwd = cwd.trim()
    if (!effectiveMachineId) { setError("Connect a machine before adding a project folder."); return }
    if (!trimmedCwd) { setError("Enter a directory path on the target machine."); return }
    setError(null)
    setSubmitting(true)
    try {
      let gitBranch: string | null | undefined
      if (selectedMachine && isPresenceOnline(selectedMachine.status)) {
        const check = await checkWorkProjectCwd(effectiveMachineId, trimmedCwd, resolvedUserId).catch(() => null)
        if (check && !check.exists) {
          setError(check.error || "Directory does not exist on the target machine.")
          return
        }
        if (check?.gitBranch) gitBranch = check.gitBranch
      }
      const result = await createProject.mutateAsync({ machineId: effectiveMachineId, cwd: trimmedCwd, name: name.trim() || inferProjectName(trimmedCwd), ...(gitBranch ? { gitBranch } : {}) })
      onCreated?.(result.project)
      setCwd("")
      setName("")
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Failed to add project folder.")
    } finally {
      setSubmitting(false)
    }
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) invalidatePick()
    setError(null)
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FolderPlus className="size-4 text-primary" /><span>Add project folder</span></DialogTitle>
          <DialogDescription>Group native coding threads under a directory on one of your machines.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { void handleSubmit(e) }} className="flex flex-col gap-4">
          {machines.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="work-project-machine">Machine</Label>
              <Select
                value={effectiveMachineId}
                disabled={pickingDirectory || submitting || createProject.isPending}
                onValueChange={(v) => {
                  if (v) {
                    invalidatePick()
                    setMachineId(v)
                  }
                }}
              >
                <SelectTrigger id="work-project-machine" className="w-full">
                  <SelectValue placeholder="Select a machine">
                    {selectedMachine ? <PresenceStatus online={isPresenceOnline(selectedMachine.status)} label={selectedMachine.displayName} /> : null}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {machines.map((m) => (
                    <SelectItem key={m.id} value={m.id}><PresenceStatus online={isPresenceOnline(m.status)} label={m.displayName} /></SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              No machines connected yet. Connect a machine in Home → Machines before adding a project folder.
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="work-project-cwd">Directory path</Label>
            <div className="flex items-center gap-2">
              <Input id="work-project-cwd" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="~/work/my-repo" maxLength={WORK_CWD_MAX_LENGTH} className="min-w-0 flex-1 font-mono text-sm" autoFocus />
              {showBrowseButton && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid="work-browse-directory-button"
                  disabled={pickingDirectory || submitting || createProject.isPending}
                  onClick={() => { void handleBrowseDirectory() }}
                  className="shrink-0"
                >
                  <FolderOpen className="size-4" />
                  <span>Browse…</span>
                </Button>
              )}
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="work-project-name">Display name (optional)</Label>
            <Input id="work-project-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={cwd.trim() ? inferProjectName(cwd) : "my-repo"} maxLength={WORK_PROJECT_NAME_MAX_LENGTH} />
          </div>
          {error && <p role="alert" className="text-xs font-medium text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={pickingDirectory || submitting || createProject.isPending || !cwd.trim() || !effectiveMachineId}>{submitting || createProject.isPending ? "Checking…" : "Add project"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
