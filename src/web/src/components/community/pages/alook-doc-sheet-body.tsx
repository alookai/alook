"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  AlertCircle,
  FileText,
  Lock,
  Maximize,
  Minimize,
  Pencil,
  RefreshCw,
  XIcon,
} from "@/components/icons/lucide"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  useApplicationOwner,
} from "@/lib/application-owner"
import {
  docJsonToMarkdown,
  extractDocHeadings,
  fallbackTextToDocJson,
  stripLeadingMatchingTitleHeading,
  type DocHeading,
  type DocNode,
} from "@alook/shared/doc-markdown-ast"
import {
  AlookDocConflictError,
  classifyPageViewerError,
  fetchDocContent,
  saveDocContent,
  type AlookDocConflictSnapshot,
  type AlookDocPayload,
  type AlookPageOpenTarget,
} from "@/lib/community/media/open-artifact"
import { useConsumePrefetchedDoc } from "@/hooks/community/use-page-viewer-prefetch"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { AlookDocReader } from "./alook-doc-reader"
import styles from "./alook-doc-editorial.module.css"

const alookDocEditorLazy = createPreloadableLazy(
  () => import("./alook-doc-editor").then((mod) => mod.AlookDocEditor),
  () => <PageLoadingOverlay compact label="Preparing editor…" testId={tid.openArtifactStatus} />,
)
const LazyAlookDocEditor = alookDocEditorLazy.Component

export function AlookDocSheetSurface({
  openNonce,
  page,
  sourceMessageId,
  open,
  fullscreen,
  onToggleFullscreen,
  onClose,
  titleSlot,
  tocTrigger,
  shareTrigger,
}: {
  openNonce: number
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
  titleSlot: (title: string) => React.ReactNode
  tocTrigger: (headings: DocHeading[]) => React.ReactNode
  shareTrigger: (pageId: string) => React.ReactNode
}) {
  const owner = useApplicationOwner()

  const { initialData: prefetchedDoc, consumeInFlightPrefetch } = useConsumePrefetchedDoc(
    page?.id ?? null,
    sourceMessageId,
    open,
  )

  const [savedDoc, setSavedDoc] = useState<AlookDocPayload | null>(null)
  const [editing, setEditing] = useState(false)
  const [editorSessionKey, setEditorSessionKey] = useState(0)
  const [draftTitle, setDraftTitle] = useState("")
  const [editorInitialDoc, setEditorInitialDoc] = useState<DocNode | null>(null)
  const [bodyDirty, setBodyDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<AlookDocConflictSnapshot | null>(null)
  const getMarkdownRef = useRef<(() => string) | null>(null)

  const docQuery = useQuery({
    queryKey: applicationKey(
      owner,
      "alook-doc-content",
      page?.id ?? null,
      sourceMessageId ?? null,
      openNonce,
    ),
    enabled: open && page !== null,
    initialData: prefetchedDoc,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      const assert = () => assertApplicationOwner(token, signal)
      assert()
      if (!page) throw new Error("No doc selected")
      const inFlight = await consumeInFlightPrefetch(signal)
      assert()
      if (inFlight) return inFlight
      const result = await fetchDocContent(page.id, { signal, sourceMessageId })
      assert()
      return result
    },
  }, owner.queryClient)

  const doc = savedDoc ?? docQuery.data ?? null
  const displayTitle = editing ? (draftTitle || doc?.title || page?.title || "Untitled doc") : (doc?.title ?? page?.title ?? "Doc")

  const parsedDoc = useMemo(() => {
    if (!doc) return null
    const ast = doc.doc
      ? stripLeadingMatchingTitleHeading(doc.doc, doc.title)
      : fallbackTextToDocJson(doc.markdown)
    return {
      doc: ast,
      headings: doc.headings ?? extractDocHeadings(ast),
    }
  }, [doc])

  const headings = parsedDoc?.headings ?? []

  const isDirty = Boolean(
    editing
    && doc
    && (bodyDirty || draftTitle.trim() !== doc.title.trim()),
  )

  const handleEnterEdit = useCallback(() => {
    if (!doc || !doc.canEdit || !parsedDoc) return
    setDraftTitle(doc.title)
    setEditorInitialDoc(parsedDoc.doc)
    setBodyDirty(false)
    setConflict(null)
    setEditorSessionKey((k) => k + 1)
    setEditing(true)
  }, [doc, parsedDoc])

  const handleCancelEdit = useCallback(() => {
    setEditing(false)
    setBodyDirty(false)
    setConflict(null)
  }, [])

  const performSave = useCallback(async (overrideEtag?: string) => {
    if (!doc || !page || saving) return
    const targetEtag = overrideEtag ?? doc.etag
    const nextMarkdown = getMarkdownRef.current
      ? getMarkdownRef.current()
      : (editorInitialDoc ? docJsonToMarkdown(editorInitialDoc) : doc.markdown)
    setSaving(true)
    setConflict(null)
    try {
      const updated = await saveDocContent(page.id, {
        markdown: nextMarkdown,
        title: draftTitle.trim() || doc.title,
        ifMatch: targetEtag,
        sourceMessageId,
      })
      setSavedDoc(updated)
      setDraftTitle(updated.title)
      setBodyDirty(false)
      setEditing(false)
      toast.success("Doc saved")
    } catch (error) {
      if (error instanceof AlookDocConflictError) {
        setConflict(error.current ?? null)
        toast.error("This doc was updated elsewhere")
      } else {
        toast.error(error instanceof Error ? error.message : "Could not save doc")
      }
    } finally {
      setSaving(false)
    }
  }, [doc, draftTitle, editorInitialDoc, page, saving, sourceMessageId])

  const handleReloadConflict = useCallback(() => {
    if (!doc || !conflict) return
    const reloaded: AlookDocPayload = {
      ...doc,
      title: conflict.title,
      markdown: conflict.markdown,
      ...(conflict.doc ? { doc: conflict.doc } : {}),
      ...(conflict.headings ? { headings: conflict.headings } : {}),
      etag: conflict.etag,
      updatedAt: conflict.updatedAt,
      ...(conflict.updatedBy ? { updatedBy: conflict.updatedBy } : {}),
    }
    const stripped = reloaded.doc
      ? stripLeadingMatchingTitleHeading(reloaded.doc, reloaded.title)
      : fallbackTextToDocJson(reloaded.markdown)
    setSavedDoc(reloaded)
    setDraftTitle(reloaded.title)
    setEditorInitialDoc(stripped)
    setBodyDirty(false)
    setConflict(null)
    setEditorSessionKey((k) => k + 1)
  }, [conflict, doc])

  const warmEditorChunk = useCallback(() => {
    void alookDocEditorLazy.preload().catch(() => {})
  }, [])

  const errorInfo = docQuery.isError && !doc ? classifyPageViewerError(docQuery.error) : null
  const showHeader = Boolean(doc?.canEdit)

  return (
    <>
      {showHeader ? (
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted/70 text-foreground/80">
              <FileText className="size-3.5 shrink-0" aria-hidden="true" />
            </span>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {titleSlot(displayTitle)}
              {editing && (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      isDirty ? "bg-warning" : "bg-primary",
                    )}
                    aria-hidden="true"
                  />
                  <span className="hidden sm:inline">{saving ? "Saving…" : isDirty ? "Unsaved" : "Editing"}</span>
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {!editing && !fullscreen && headings.length >= 3 && tocTrigger(headings)}

            {doc?.canEdit && !editing && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={tid.docEditButton}
                onPointerEnter={warmEditorChunk}
                onPointerDown={warmEditorChunk}
                onFocus={warmEditorChunk}
                onClick={handleEnterEdit}
                className="h-11 gap-1.5 px-2.5 text-xs font-medium sm:h-8"
              >
                <Pencil className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Edit</span>
              </Button>
            )}

            {editing && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  data-testid={tid.docCancelButton}
                  onClick={handleCancelEdit}
                  className="h-11 px-2.5 text-xs font-medium sm:h-8"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={saving || !isDirty}
                  data-testid={tid.docSaveButton}
                  onClick={() => { void performSave() }}
                  className="h-11 px-3 text-xs font-medium sm:h-8"
                >
                  {saving ? "Saving…" : "Save"}
                </Button>
              </>
            )}

            {page && doc?.canManageShare && !editing && shareTrigger(page.id)}

            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={tid.openArtifactFullscreen}
              tooltip={fullscreen ? "Exit full screen" : "Expand to full screen"}
              aria-pressed={fullscreen}
              onClick={onToggleFullscreen}
              className="hidden size-8 sm:inline-flex"
            >
              {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </IconButton>

            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip="Close doc"
              onClick={onClose}
              className="size-11 sm:size-8"
            >
              <XIcon className="size-4" />
            </IconButton>
          </div>
        </header>
      ) : (
        <>
          <div className="sr-only">{titleSlot(displayTitle)}</div>
          <div
            data-testid={tid.sheetCornerActions}
            className="absolute top-3 right-3 z-20 flex items-center gap-0.5 rounded-full border border-border bg-card p-1 text-foreground shadow-sm"
          >
            {!fullscreen && headings.length >= 3 && tocTrigger(headings)}
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={tid.openArtifactFullscreen}
              tooltip={fullscreen ? "Exit full screen" : "Expand to full screen"}
              aria-pressed={fullscreen}
              onClick={onToggleFullscreen}
              className="hidden size-8 sm:inline-flex"
            >
              {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </IconButton>
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip="Close doc"
              onClick={onClose}
              className="size-11 sm:size-8"
            >
              <XIcon className="size-4" />
            </IconButton>
          </div>
        </>
      )}

      <div className={styles.shell}>
        {conflict && editing && (
          <div
            role="alert"
            data-testid={tid.docConflictBanner}
            className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/70 px-4 py-2.5 text-xs"
          >
            <p className="text-foreground">
              This doc changed on the server while you were editing. Your draft is still here.
            </p>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={handleReloadConflict}
                className="h-7 px-2.5 text-xs"
              >
                Reload latest
              </Button>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={saving}
                onClick={() => { void performSave(conflict.etag) }}
                className="h-7 px-2.5 text-xs"
              >
                Overwrite with mine
              </Button>
            </div>
          </div>
        )}

        {docQuery.isPending && !doc && (
          <PageLoadingOverlay
            compact
            label="Opening Doc…"
            testId={tid.openArtifactStatus}
          />
        )}

        {errorInfo && (
          <div
            role="alert"
            data-testid={errorInfo.kind === "revoked" ? tid.openArtifactRevoked : tid.openArtifactStatus}
            className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          >
            <div className="flex flex-col items-center gap-3">
              <div className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
                {errorInfo.kind === "revoked" || errorInfo.kind === "unauthenticated"
                  ? <Lock className="size-7" aria-hidden="true" />
                  : <AlertCircle className="size-7" aria-hidden="true" />}
              </div>
              <p className="max-w-65 text-sm font-medium text-foreground">{errorInfo.title}</p>
              <p className="-mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">{errorInfo.description}</p>
            </div>
            <div className="flex items-center gap-2">
              {errorInfo.retryable && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid={tid.openArtifactRetry}
                  onClick={() => { void docQuery.refetch() }}
                  className="gap-1.5"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry</span>
                </Button>
              )}
              <Button type="button" variant="outline" onClick={onClose}>
                Close
              </Button>
            </div>
          </div>
        )}

        {doc && parsedDoc && !editing && (
          <AlookDocReader
            title={doc.title}
            markdown={doc.markdown}
            parsedDoc={parsedDoc.doc}
            updatedAt={doc.updatedAt}
            fullscreen={fullscreen}
            headerless={!showHeader}
            headings={parsedDoc.headings}
          />
        )}

        {doc && editing && (
          <LazyAlookDocEditor
            key={editorSessionKey}
            title={draftTitle}
            initialDoc={editorInitialDoc ?? parsedDoc?.doc}
            fullscreen={fullscreen}
            saving={saving}
            onTitleChange={setDraftTitle}
            onDirtyChange={setBodyDirty}
            getMarkdownRef={getMarkdownRef}
            onSave={() => { void performSave() }}
          />
        )}
      </div>
    </>
  )
}
