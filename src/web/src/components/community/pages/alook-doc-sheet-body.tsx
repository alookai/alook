"use client"

import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_pages_doc_preparing_editor } from "#paraglide/messages/community_pages_doc_preparing_editor"
import { community_pages_doc_state_editing } from "#paraglide/messages/community_pages_doc_state_editing"
import { community_pages_doc_state_unsaved } from "#paraglide/messages/community_pages_doc_state_unsaved"
import { community_pages_opening_doc } from "#paraglide/messages/community_pages_opening_doc"
import { community_pages_skill_hide_files } from "#paraglide/messages/community_pages_skill_hide_files"
import { community_pages_skill_show_files } from "#paraglide/messages/community_pages_skill_show_files"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { home_demo_edit } from "#paraglide/messages/home_demo_edit"
import { common_action_save } from "#paraglide/messages/common_action_save"
import { useDesktopPaneGuard, useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"
import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { Blocks, FileText, PanelLeft, PanelLeftClose, Pencil } from "@/components/icons/lucide"
import {
  ARTIFACT_TOOLBAR_BTN_CLASS,
  ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS,
  ArtifactActionBar,
  ArtifactConflictBanner,
  ArtifactCornerActions,
  ArtifactErrorState,
  ArtifactWindowButtons,
  PageLoadingOverlay,
} from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { IconButton } from "@/components/ui/icon-button"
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
  formatPagesError,
  saveDocContent,
  type AlookDocConflictSnapshot,
  type AlookDocPayload,
  type AlookPageOpenTarget,
  type AlookSkillAssetItem,
} from "@/lib/community/media/open-artifact"
import { useApplicationOwner } from "@/lib/application-owner"
import { alookDocContentQueryKey, useAlookDocQuery } from "@/hooks/community/use-page-viewer-prefetch"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { AlookDocReader } from "./alook-doc-reader"
import {
  isMarkdownBundleAsset,
  isPreviewableBundleAsset,
  SKILL_ENTRY_PATH,
} from "@/lib/community/media/page-bundle-api"
import {
  PageBundleAssetViewer,
  PageBundleFileTreeRail,
  PageBundleMobileFileDrawer,
} from "./page-bundle-file-tree"
import { usePageBundleFiles } from "@/hooks/community/use-page-bundle-files"
import styles from "./alook-doc-editorial.module.css"

const alookDocEditorLazy = createPreloadableLazy(
  () => import("./alook-doc-editor").then((mod) => mod.AlookDocEditor),
  () => <PageLoadingOverlay compact label={community_pages_doc_preparing_editor()} testId={tid.openArtifactStatus} />,
)
const LazyAlookDocEditor = alookDocEditorLazy.Component

const BUNDLE_NAV_BTN_CLASS = cn(
  "size-8 rounded-lg bg-transparent text-muted-foreground hover:bg-foreground/6",
  "hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground",
  "dark:hover:bg-white/8",
)

function BundleNavToggle({
  expanded,
  slot,
  visibilityClass,
  onClick,
}: {
  expanded: boolean
  slot: string
  visibilityClass: string
  onClick: () => void
}) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="icon-sm"
      data-skill-nav-toggle={slot}
      aria-expanded={expanded}
      tooltip={expanded ? community_pages_skill_hide_files() : community_pages_skill_show_files()}
      onClick={onClick}
      className={cn(visibilityClass, BUNDLE_NAV_BTN_CLASS)}
    >
      {expanded
        ? <PanelLeftClose className="size-4" aria-hidden="true" />
        : <PanelLeft className="size-4" aria-hidden="true" />}
    </IconButton>
  )
}

export function AlookDocSheetSurface({
  openNonce: _openNonce,
  page,
  sourceMessageId,
  open,
  fullscreen,
  onToggleFullscreen,
  onClose,
  titleSlot,
  tocTrigger,
  shareTrigger,
  skillAssets,
  initialSelectedSkillPath,
  initialSidebarOpen = true,
  initialMobileTreeOpen = false,
  skillPreviewTextByPath,
}: {
  openNonce: number
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
  titleSlot: (title: string, srOnly?: boolean) => React.ReactNode
  tocTrigger: (headings: DocHeading[]) => React.ReactNode
  shareTrigger: (pageId: string, canManageShare?: boolean) => React.ReactNode
  skillAssets?: readonly AlookSkillAssetItem[]
  initialSelectedSkillPath?: string
  initialSidebarOpen?: boolean
  initialMobileTreeOpen?: boolean
  skillPreviewTextByPath?: Readonly<Record<string, string>>
}) {
  const [savedDoc, setSavedDoc] = useState<AlookDocPayload | null>(null)
  const [editing, setEditing] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(initialSidebarOpen)
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState<boolean>(initialMobileTreeOpen)
  const [editorSessionKey, setEditorSessionKey] = useState(0)
  const [draftTitle, setDraftTitle] = useState("")
  const [editorInitialDoc, setEditorInitialDoc] = useState<DocNode | null>(null)
  const [bodyDirty, setBodyDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<AlookDocConflictSnapshot | null>(null)
  const getMarkdownRef = useRef<(() => string) | null>(null)

  const owner = useApplicationOwner()
  const docQuery = useAlookDocQuery(page?.id ?? null, sourceMessageId, open)

  const doc = savedDoc ?? docQuery.data ?? null
  const isSkill = (doc?.type ?? page?.type) === "skill"
  const rawBundleAssets = useMemo(
    () => skillAssets ?? doc?.assets ?? [],
    [doc?.assets, skillAssets],
  )
  const bundle = usePageBundleFiles({
    pageId: page?.id ?? null,
    pageType: doc?.type ?? page?.type,
    sourceMessageId,
    rawAssets: rawBundleAssets,
    canEdit: Boolean(doc?.canEdit),
    initialSelectedPath: initialSelectedSkillPath,
    initialPreviewTextByPath: skillPreviewTextByPath,
  })
  const hasSkillNavigator = isSkill && bundle.assets.length > 0
  const selectedSkillAsset = hasSkillNavigator ? bundle.selectedAsset : null
  const isMarkdownAsset = Boolean(selectedSkillAsset && isMarkdownBundleAsset(selectedSkillAsset))
  const editingAny = editing || bundle.editingAsset
  const savingAny = saving || bundle.savingAsset
  useAutoReloadBlocker(() => editingAny || savingAny)
  const viewingSkillAsset = Boolean(selectedSkillAsset && !editing)
  const canEditCurrentSkillFile = !selectedSkillAsset
    || (isPreviewableBundleAsset(selectedSkillAsset) && bundle.selectedText !== undefined)
  const displayTitle = editing
    ? (draftTitle || doc?.title || page?.title || m.community_pages_doc_title_placeholder())
    : (doc?.title ?? page?.title ?? m.community_onboarding_agent_doc_label())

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
    (editing && doc && (bodyDirty || draftTitle.trim() !== doc.title.trim()))
    || (bundle.editingAsset && (isMarkdownAsset ? bodyDirty : bundle.isAssetDirty)),
  )

  useDesktopPaneGuard(isDirty, savingAny)

  const handleEnterEdit = useCallback(() => {
    if (!doc || !doc.canEdit) return
    if (selectedSkillAsset) {
      if (isMarkdownAsset && bundle.selectedText !== undefined) {
        setEditorInitialDoc(fallbackTextToDocJson(bundle.selectedText))
        setBodyDirty(false)
        setEditorSessionKey((k) => k + 1)
      }
      bundle.enterAssetEdit()
      return
    }
    if (!parsedDoc) return
    setDraftTitle(doc.title)
    setEditorInitialDoc(parsedDoc.doc)
    setBodyDirty(false)
    setConflict(null)
    setEditorSessionKey((k) => k + 1)
    setEditing(true)
  }, [bundle, doc, isMarkdownAsset, parsedDoc, selectedSkillAsset])

  const handleCancelEdit = useCallback(() => {
    if (bundle.editingAsset) {
      bundle.cancelAssetEdit()
      setBodyDirty(false)
      return
    }
    setEditing(false)
    setBodyDirty(false)
    setConflict(null)
  }, [bundle])

  const performSaveAsset = useCallback(async (overrideEtag?: string) => {
    const nextText = isMarkdownAsset
      ? (getMarkdownRef.current ? getMarkdownRef.current() : bundle.draftText)
      : bundle.draftText
    await bundle.saveAsset(nextText, overrideEtag)
    setBodyDirty(false)
  }, [bundle, isMarkdownAsset])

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
      owner.queryClient.setQueryData(alookDocContentQueryKey(owner, page.id, sourceMessageId), updated)
      setDraftTitle(updated.title)
      setBodyDirty(false)
      setEditing(false)
      toast.success(m.community_pages_doc_saved())
    } catch (error) {
      if (error instanceof AlookDocConflictError) {
        setConflict(error.current ?? null)
        toast.error(m.community_pages_doc_updated_elsewhere())
      } else {
        toast.error(formatPagesError(error, m.community_pages_doc_save_error()))
      }
    } finally {
      setSaving(false)
    }
  }, [doc, draftTitle, editorInitialDoc, owner, page, saving, sourceMessageId])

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
    if (page) {
      owner.queryClient.setQueryData(alookDocContentQueryKey(owner, page.id, sourceMessageId), reloaded)
    }
    setDraftTitle(reloaded.title)
    setEditorInitialDoc(stripped)
    setBodyDirty(false)
    setConflict(null)
    setEditorSessionKey((k) => k + 1)
  }, [conflict, doc, owner, page, sourceMessageId])

  const warmEditorChunk = useCallback(() => {
    void alookDocEditorLazy.preload().catch(() => {})
  }, [])

  const errorInfo = docQuery.isError && !doc ? classifyPageViewerError(docQuery.error) : null
  const embedded = Boolean(useDesktopPaneItem())
  const showHeader = !embedded && (Boolean(doc?.canEdit) || hasSkillNavigator)
  const showEmbeddedEditHeader = embedded && editingAny
  const showTopHeader = showEmbeddedEditHeader || showHeader
  const docActions = (
    <>
      {!editingAny && !viewingSkillAsset && !fullscreen && headings.length >= 3 && tocTrigger(headings)}
      {doc?.canEdit && !editingAny && canEditCurrentSkillFile && (
        <Button type="button" variant="ghost" size="sm" data-testid={tid.docEditButton}
          onPointerEnter={warmEditorChunk} onPointerDown={warmEditorChunk} onFocus={warmEditorChunk} onClick={handleEnterEdit}
          className={ARTIFACT_TOOLBAR_BTN_CLASS}>
          <Pencil className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{home_demo_edit()}</span>
        </Button>
      )}
      {editingAny && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={savingAny}
            data-testid={tid.docCancelButton}
            onClick={handleCancelEdit}
            className={ARTIFACT_TOOLBAR_BTN_CLASS}
          >
            {common_action_cancel()}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={savingAny || !isDirty}
            data-testid={tid.docSaveButton}
            onClick={() => {
              if (bundle.editingAsset) void performSaveAsset()
              else void performSave()
            }}
            className={ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS}
          >
            {savingAny ? community_settings_saving() : common_action_save()}
          </Button>
        </>
      )}
      {page && doc && !editingAny && shareTrigger(page.id, Boolean(doc.canManageShare))}
    </>
  )

  const editingStatusBadge = (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className={cn("size-1.5 rounded-full", isDirty ? "bg-warning" : "bg-primary")} aria-hidden="true" />
      <span className={showEmbeddedEditHeader ? undefined : "hidden sm:inline"}>
        {savingAny
          ? community_settings_saving()
          : isDirty
            ? community_pages_doc_state_unsaved()
            : community_pages_doc_state_editing()}
      </span>
    </span>
  )

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {showTopHeader ? (
        <header className="flex shrink-0 items-center justify-between gap-2 px-3 pt-3 pb-1 sm:pr-3 sm:pl-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {showEmbeddedEditHeader ? (
              <>
                <div className="sr-only">{titleSlot(displayTitle, true)}</div>
                {editingStatusBadge}
              </>
            ) : (
              <>
                {hasSkillNavigator && !editingAny && (
                  <>
                    <BundleNavToggle
                      expanded={sidebarOpen}
                      slot="skill-sidebar-toggle"
                      visibilityClass="hidden md:inline-flex"
                      onClick={() => setSidebarOpen((v) => !v)}
                    />
                    <BundleNavToggle
                      expanded={mobileDrawerOpen}
                      slot="skill-mobile-drawer-toggle"
                      visibilityClass="inline-flex md:hidden"
                      onClick={() => setMobileDrawerOpen((v) => !v)}
                    />
                  </>
                )}
                {isSkill
                  ? <Blocks className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  : <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
                {titleSlot(displayTitle, false)}
                {editingAny && editingStatusBadge}
              </>
            )}
          </div>
          <ArtifactActionBar>
            {docActions}
            <ArtifactWindowButtons
              fullscreen={fullscreen}
              onToggleFullscreen={onToggleFullscreen}
              onClose={onClose}
              closeTooltip={m.community_pages_doc_close_tooltip()}
            />
          </ArtifactActionBar>
        </header>
      ) : (
        <>
          <div className="sr-only">{titleSlot(displayTitle, true)}</div>
          <ArtifactCornerActions
            fullscreen={fullscreen}
            onToggleFullscreen={onToggleFullscreen}
            onClose={onClose}
            closeTooltip={m.community_pages_doc_close_tooltip()}
            leading={embedded ? docActions : (!fullscreen && headings.length >= 3 ? tocTrigger(headings) : undefined)}
          />
        </>
      )}

      <div className={styles.shell}>
        {conflict && editing && (
          <ArtifactConflictBanner
            message={m.community_pages_doc_conflict_banner()}
            saving={saving}
            onReload={handleReloadConflict}
            onOverwrite={() => { void performSave(conflict.etag) }}
          />
        )}
        {bundle.conflictEtag !== null && bundle.editingAsset && (
          <ArtifactConflictBanner
            message={m.community_pages_skill_file_conflict()}
            saving={bundle.savingAsset}
            onReload={() => { void bundle.reloadConflictAsset() }}
            onOverwrite={() => { void performSaveAsset(bundle.conflictEtag || undefined) }}
          />
        )}

        {docQuery.isPending && !doc && (
          <PageLoadingOverlay
            compact
            label={community_pages_opening_doc()}
            testId={tid.openArtifactStatus}
          />
        )}

        {errorInfo && (
          <ArtifactErrorState error={errorInfo} onRetry={() => { void docQuery.refetch() }} onClose={onClose} />
        )}

        {doc && parsedDoc && !editing && (() => {
          const reader = (
            <AlookDocReader
              title={doc.title}
              markdown={doc.markdown}
              parsedDoc={parsedDoc.doc}
              updatedAt={doc.updatedAt}
              fullscreen={fullscreen}
              headerless={!showHeader && !showEmbeddedEditHeader}
              headings={parsedDoc.headings}
              isSkill={isSkill}
              skillMeta={doc.skillMeta}
            />
          )
          if (!hasSkillNavigator) return reader
          return (
            <div className="flex min-h-0 flex-1">
              {sidebarOpen && !bundle.editingAsset && (
                <PageBundleFileTreeRail
                  assets={bundle.assets}
                  selectedPath={selectedSkillAsset ? selectedSkillAsset.path : SKILL_ENTRY_PATH}
                  onSelectPath={bundle.selectPath}
                />
              )}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {selectedSkillAsset ? (
                  bundle.editingAsset && isMarkdownAsset ? (
                    <LazyAlookDocEditor
                      loadControl={{ active: open }}
                      key={editorSessionKey}
                      title={selectedSkillAsset.path.split("/").pop() ?? selectedSkillAsset.path}
                      initialDoc={editorInitialDoc ?? fallbackTextToDocJson(bundle.draftText)}
                      fullscreen={fullscreen}
                      saving={bundle.savingAsset}
                      onTitleChange={() => {}}
                      onDirtyChange={setBodyDirty}
                      getMarkdownRef={getMarkdownRef}
                      onSave={() => { void performSaveAsset() }}
                    />
                  ) : (
                    <PageBundleAssetViewer
                      asset={selectedSkillAsset}
                      skillSlug={doc.skillMeta?.name}
                      canEdit={Boolean(doc.canEdit)}
                      previewText={bundle.selectedText}
                      loading={bundle.loadingAsset}
                      loadError={bundle.loadError}
                      editing={bundle.editingAsset}
                      draftText={bundle.draftText}
                      saving={bundle.savingAsset}
                      onDraftChange={bundle.setDraftText}
                      onSaveShortcut={() => { if (bundle.isAssetDirty) void performSaveAsset() }}
                      onRetry={bundle.retryLoadAsset}
                      onDownload={bundle.downloadAsset}
                      onDelete={bundle.setPendingDeleteAsset}
                    />
                  )
                ) : reader}
              </div>
            </div>
          )
        })()}

        {doc && editing && (
          <LazyAlookDocEditor
            loadControl={{ active: open }}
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

      {doc && parsedDoc && !editingAny && hasSkillNavigator && (
        <PageBundleMobileFileDrawer
          open={mobileDrawerOpen}
          onClose={() => setMobileDrawerOpen(false)}
          assets={bundle.assets}
          selectedPath={selectedSkillAsset ? selectedSkillAsset.path : SKILL_ENTRY_PATH}
          onSelectPath={bundle.selectPath}
        />
      )}

      <ConfirmDialog
        alert
        open={bundle.pendingDeleteAsset !== null}
        onOpenChange={(nextOpen) => { if (!nextOpen) bundle.setPendingDeleteAsset(null) }}
        title={m.community_pages_skill_file_delete_title()}
        description={m.community_pages_skill_file_delete_desc({
          name: bundle.pendingDeleteAsset?.path ?? "",
        })}
        confirmLabel={m.community_bots_local_triggers_delete_action()}
        confirmVariant="destructive"
        loading={bundle.deletingAsset}
        onConfirm={() => { void bundle.confirmDeleteAsset() }}
      />
    </div>
  )
}
