"use client"

import { useContext, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react"
import { keepPreviousData, QueryClientContext, useQuery } from "@tanstack/react-query"
import { isPresenceOnline, WORK_CWD_MAX_LENGTH, WORK_PROJECT_NAME_MAX_LENGTH, type WorkProjectSummary } from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { Folder, FolderOpen, FolderPlus, GitBranch } from "lucide-react"
import { ChevronRight } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { PresenceStatus } from "@/components/community/presence-status"
import { isImeComposingKeyEvent } from "@/hooks/community/use-work-escape-stop"
import { useLocalBridgeStatus, usePickWorkDirectorySupported, useWorkDirectoryPicker } from "@/hooks/community/use-work-local-win"
import { checkWorkProjectCwd, useCreateWorkProject } from "@/hooks/community/use-work-threads"
import { apiFetch } from "@/lib/api/client"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { isLocalWorkThread } from "@/lib/community/notifications/desktop-local-work-bridge"
import { cn } from "@/lib/utils"
import type { MachineSummary } from "@/hooks/community/use-machines"

type WorkDirCandidate = {
  name: string
  path: string
  isGitRepo: boolean
}

type WorkListDirsResult = {
  ok: boolean
  baseDir: string
  entries: WorkDirCandidate[]
  error?: string
}

const EMPTY_DIR_CANDIDATES: readonly WorkDirCandidate[] = []

function normalizeWorkCwdInput(raw: string): string {
  return raw.trim().replace(/^\uFF5E/, "~")
}

function appendTrailingSlash(path: string): string {
  return path.endsWith("/") ? path : `${path}/`
}

function stripTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "")
}

function inferProjectName(cwd: string): string {
  const cleaned = normalizeWorkCwdInput(cwd).replace(/[\\/]+$/, "")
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
  const [cwdFocused, setCwdFocused] = useState(false)
  const [candidatesDismissed, setCandidatesDismissed] = useState(false)
  const [highlightState, setHighlightState] = useState<{ scopeKey: string; index: number }>({ scopeKey: "", index: 0 })
  const cwdInputRef = useRef<HTMLInputElement | null>(null)
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const createProject = useCreateWorkProject()
  const localBridge = useLocalBridgeStatus()
  const pickDirectorySupported = usePickWorkDirectorySupported()
  const selectedMachine = machines.find((m) => m.id === machineId) ?? machines[0]
  const effectiveMachineId = selectedMachine?.id ?? ""
  const machineOnline = Boolean(selectedMachine && isPresenceOnline(selectedMachine.status))
  const normalizedPrefix = normalizeWorkCwdInput(cwd)
  const candidateScopeKey = `${effectiveMachineId}\0${normalizedPrefix}`
  const canQueryDirs = open && cwdFocused && !candidatesDismissed && Boolean(effectiveMachineId) && machineOnline

  const dirsQuery = useQuery<WorkListDirsResult>({
    queryKey: ["work-project-list-dirs", effectiveMachineId, normalizedPrefix],
    queryFn: ({ signal }) =>
      apiFetch<WorkListDirsResult>("/api/work/projects/list-dirs", {
        method: "POST",
        body: JSON.stringify({ machineId: effectiveMachineId, prefix: normalizedPrefix }),
        signal,
      }),
    enabled: canQueryDirs,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    retry: false,
  })

  const dirEntries = dirsQuery.data?.ok ? dirsQuery.data.entries : EMPTY_DIR_CANDIDATES
  const rawHighlightedIndex = highlightState.scopeKey === candidateScopeKey ? highlightState.index : 0
  const highlightedIndex = dirEntries.length > 0 ? Math.min(rawHighlightedIndex, dirEntries.length - 1) : -1
  const showCandidatePanel = canQueryDirs && (dirEntries.length > 0 || dirsQuery.isPending || Boolean(dirsQuery.data))

  const { pickingDirectory, pickDirectory, invalidatePick } = useWorkDirectoryPicker(open, effectiveMachineId)
  const showBrowseButton =
    isTauri()
    && isDesktop()
    && pickDirectorySupported
    && isLocalWorkThread(localBridge, effectiveMachineId, resolvedUserId)

  const selectCandidate = (entry: WorkDirCandidate) => {
    setCwd(entry.path)
    setError(null)
    setHighlightState({ scopeKey: `${effectiveMachineId}\0${normalizeWorkCwdInput(entry.path)}`, index: 0 })
    cwdInputRef.current?.focus()
  }

  const drillIntoCandidate = (entry: WorkDirCandidate) => {
    const nextCwd = appendTrailingSlash(entry.path)
    setCwd(nextCwd)
    setCandidatesDismissed(false)
    setError(null)
    setHighlightState({ scopeKey: `${effectiveMachineId}\0${normalizeWorkCwdInput(nextCwd)}`, index: 0 })
    cwdInputRef.current?.focus()
  }

  const handleCwdKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(e)) return
    if (!showCandidatePanel) return

    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      e.nativeEvent.stopImmediatePropagation()
      setCandidatesDismissed(true)
      return
    }

    if (dirEntries.length === 0) return

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const delta = e.key === "ArrowDown" ? 1 : -1
      const base = highlightedIndex < 0 ? 0 : highlightedIndex
      const nextIndex = (base + delta + dirEntries.length) % dirEntries.length
      setHighlightState({ scopeKey: candidateScopeKey, index: nextIndex })
      const nextEntry = dirEntries[nextIndex]
      if (nextEntry) {
        rowElsRef.current.get(nextEntry.path)?.scrollIntoView({ block: "nearest" })
      }
      return
    }

    if (e.key === "Tab" && !e.shiftKey) {
      const target = dirEntries[highlightedIndex >= 0 ? highlightedIndex : 0]
      if (!target) return
      e.preventDefault()
      drillIntoCandidate(target)
      return
    }

    if (e.key === "Enter" && highlightedIndex >= 0) {
      const target = dirEntries[highlightedIndex]
      if (!target) return
      const alreadyExactMatch =
        normalizedPrefix.length > 0
        && stripTrailingSlashes(normalizedPrefix) === stripTrailingSlashes(target.path)
      if (!alreadyExactMatch) {
        e.preventDefault()
        selectCandidate(target)
      }
    }
  }

  const handleBrowseDirectory = async () => {
    if (pickingDirectory || submitting || createProject.isPending) return
    const selected = await pickDirectory({
      defaultPath: normalizeWorkCwdInput(cwd) || undefined,
      title: "Select folder",
    })
    if (selected) {
      setCwd(selected)
      setError(null)
    }
  }

  const handleSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pickingDirectory || submitting || createProject.isPending) return
    const trimmedCwd = normalizeWorkCwdInput(cwd)
    if (!effectiveMachineId) { setError("Connect a machine before adding a folder."); return }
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
      setError(err instanceof Error && err.message ? err.message : "Failed to add folder.")
    } finally {
      setSubmitting(false)
    }
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      invalidatePick()
      setCwdFocused(false)
      setCandidatesDismissed(false)
    }
    setError(null)
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="overflow-visible sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FolderPlus className="size-4 text-primary" /><span>Add folder</span></DialogTitle>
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
              No machines connected yet. Connect a machine in Home → Machines before adding a folder.
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="work-project-cwd">Directory path</Label>
            <div className="relative">
              <div className="flex items-center gap-2">
                <Input
                  ref={cwdInputRef}
                  id="work-project-cwd"
                  role="combobox"
                  aria-expanded={showCandidatePanel}
                  aria-controls="work-project-cwd-candidates"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    showCandidatePanel && highlightedIndex >= 0
                      ? `work-project-cwd-option-${highlightedIndex}`
                      : undefined
                  }
                  autoComplete="off"
                  value={cwd}
                  onFocus={() => {
                    setCwdFocused(true)
                    setCandidatesDismissed(false)
                  }}
                  onBlur={() => setCwdFocused(false)}
                  onKeyDown={handleCwdKeyDown}
                  onChange={(e) => {
                    setCwd(e.target.value.replace(/^(\s*)\uFF5E/, "$1~"))
                    setCandidatesDismissed(false)
                    setError(null)
                  }}
                  placeholder="~/work/my-repo"
                  maxLength={WORK_CWD_MAX_LENGTH}
                  className="min-w-0 flex-1 font-mono text-sm"
                  autoFocus
                />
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
              {showCandidatePanel && (
                <div
                  id="work-project-cwd-candidates"
                  role="listbox"
                  aria-label="Directory suggestions"
                  data-testid="work-project-cwd-candidates"
                  className="absolute inset-x-0 top-full z-20 mt-1.5 min-w-0 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-(--e2)"
                >
                  {dirEntries.length > 0 ? (
                    <ScrollArea
                      className="min-w-0 overflow-hidden"
                      viewportClassName="max-h-52 overscroll-contain scroll-fade-y scroll-fade-4"
                    >
                      <div className="flex flex-col p-1 pb-1">
                        {dirEntries.map((entry, idx) => {
                          const active = idx === highlightedIndex
                          return (
                            <div
                              key={entry.path}
                              id={`work-project-cwd-option-${idx}`}
                              role="option"
                              aria-selected={active}
                              ref={(node) => {
                                if (node) rowElsRef.current.set(entry.path, node)
                                else rowElsRef.current.delete(entry.path)
                              }}
                              onMouseDown={(e) => e.preventDefault()}
                              onMouseEnter={() => setHighlightState({ scopeKey: candidateScopeKey, index: idx })}
                              onClick={() => selectCandidate(entry)}
                              className={cn(
                                "flex min-h-9 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors sm:min-h-8 sm:py-1",
                                active
                                  ? "bg-accent text-accent-foreground"
                                  : "text-foreground/90 hover:bg-accent/60",
                              )}
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <div className="flex min-w-0 flex-1 flex-col">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span className="truncate font-mono text-xs font-medium">{entry.name}</span>
                                    {entry.isGitRepo && (
                                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 font-mono text-xs leading-none text-primary">
                                        <GitBranch className="size-2.5 shrink-0" aria-hidden="true" />
                                        <span>git</span>
                                      </span>
                                    )}
                                  </div>
                                  <span className="truncate font-mono text-xs text-muted-foreground/75">
                                    {entry.path}
                                  </span>
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {active && (
                                  <span aria-hidden="true" className="hidden font-mono text-xs text-muted-foreground/75 sm:inline">
                                    Tab
                                  </span>
                                )}
                                <IconButton
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  tabIndex={-1}
                                  tooltip="Drill into directory (Tab)"
                                  aria-label={`Enter ${entry.name}/`}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    drillIntoCandidate(entry)
                                  }}
                                  className="size-6 shrink-0 rounded-md text-muted-foreground hover:bg-background/80 hover:text-foreground"
                                >
                                  <ChevronRight className="size-3.5" aria-hidden="true" />
                                </IconButton>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </ScrollArea>
                  ) : (
                    <div className="px-3 py-2.5 text-xs text-muted-foreground">
                      {dirsQuery.isPending
                        ? "Loading folders…"
                        : dirsQuery.data && !dirsQuery.data.ok
                          ? (dirsQuery.data.error || "Directory not found")
                          : "No matching folders"}
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2 border-t border-border/50 px-2.5 py-1 text-xs text-muted-foreground/80">
                    <span className="min-w-0 truncate font-mono">
                      {dirsQuery.data?.baseDir || (dirsQuery.isFetching ? "Scanning…" : "")}
                    </span>
                    <span className="shrink-0 font-mono">Tab to enter · ↑↓ select</span>
                  </div>
                </div>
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
            <Button type="submit" disabled={pickingDirectory || submitting || createProject.isPending || !cwd.trim() || !effectiveMachineId}>{submitting || createProject.isPending ? "Checking…" : "Add folder"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
