import { toast } from "sonner"

const UNDO_TIMEOUT_MS = 5_000

type PendingUndoEntry = {
  id: number
  toastId: string | number
  onUndo: () => void
  timer: number
}

let activeUndoEntry: PendingUndoEntry | null = null
let undoSeq = 0
let undoKeydownAttached = false

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  return Boolean(target.closest('[contenteditable]:not([contenteditable="false"]), .ProseMirror'))
}

function detachUndoKeydown(): void {
  if (typeof window === "undefined" || !undoKeydownAttached) return
  window.removeEventListener("keydown", handleUndoKeyDown)
  undoKeydownAttached = false
}

function clearPendingUndo(entryId?: number, dismissToast = false): void {
  const current = activeUndoEntry
  if (!current) return
  if (entryId !== undefined && current.id !== entryId) return
  globalThis.clearTimeout(current.timer)
  activeUndoEntry = null
  detachUndoKeydown()
  if (dismissToast) {
    toast.dismiss(current.toastId)
  }
}

function executePendingUndo(entryId?: number): void {
  const current = activeUndoEntry
  if (!current) return
  if (entryId !== undefined && current.id !== entryId) return
  globalThis.clearTimeout(current.timer)
  activeUndoEntry = null
  detachUndoKeydown()
  toast.dismiss(current.toastId)
  current.onUndo()
}

function handleUndoKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
  if (event.key.toLowerCase() !== "z") return
  if (isEditableKeyboardTarget(event.target)) return
  if (!activeUndoEntry) return
  event.preventDefault()
  executePendingUndo()
}

function attachUndoKeydown(): void {
  if (typeof window === "undefined" || undoKeydownAttached) return
  window.addEventListener("keydown", handleUndoKeyDown)
  undoKeydownAttached = true
}

export function hasPendingWorkUndoAction(): boolean {
  return activeUndoEntry !== null
}

export function clearWorkUndoAction(): void {
  clearPendingUndo(undefined, true)
}

export function scheduleWorkUndoAction(label: string, onUndo: () => void): void {
  clearPendingUndo(undefined, true)
  const id = undoSeq + 1
  undoSeq = id
  const timer = window.setTimeout(() => {
    clearPendingUndo(id)
  }, UNDO_TIMEOUT_MS)
  const toastId = toast(label, {
    duration: UNDO_TIMEOUT_MS,
    action: {
      label: "Undo",
      onClick: () => executePendingUndo(id),
    },
    onDismiss: () => clearPendingUndo(id),
    onAutoClose: () => clearPendingUndo(id),
  })
  activeUndoEntry = { id, toastId, onUndo, timer }
  attachUndoKeydown()
}
