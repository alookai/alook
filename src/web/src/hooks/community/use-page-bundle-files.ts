"use client"

import * as m from "#paraglide/messages"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { formatPagesError, type PageBundleAssetItem } from "@/lib/community/media/open-artifact"
import {
  buildPageAssetUrl,
  deletePageBundleAsset,
  fetchPageBundleAssetText,
  isPreviewableBundleAsset,
  PageAssetConflictError,
  savePageBundleAssetText,
  SKILL_ENTRY_PATH,
} from "@/lib/community/media/page-bundle-api"
import { isImeConfirming } from "@/lib/ime"

type LoadedAsset = { text: string; etag?: string }
type AssetEditState = { draft: string; saving: boolean; conflictEtag: string | null }
type DeleteState = { asset: PageBundleAssetItem; deleting: boolean }

export function useEscapeKeyDismiss(active: boolean, onClose: () => void) {
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (isImeConfirming(e)) return
      if (e.key === "Escape") {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [active, onClose])
}

export function usePageBundleFiles({
  pageId, pageType, sourceMessageId, rawAssets, canEdit,
  initialSelectedPath, initialPreviewTextByPath, onBundleMutated,
}: {
  pageId: string | null
  pageType: string | undefined
  sourceMessageId?: string
  rawAssets: readonly PageBundleAssetItem[]
  canEdit: boolean
  initialSelectedPath?: string
  initialPreviewTextByPath?: Readonly<Record<string, string>>
  onBundleMutated?: () => void
}) {
  const [selectedPath, setSelectedPath] = useState(initialSelectedPath ?? SKILL_ENTRY_PATH)
  const [deletedPaths, setDeletedPaths] = useState<ReadonlySet<string>>(() => new Set())
  const [sizeByPath, setSizeByPath] = useState<Record<string, number>>({})
  const [loaded, setLoaded] = useState<Record<string, LoadedAsset>>(() =>
    Object.fromEntries(Object.entries(initialPreviewTextByPath ?? {}).map(([k, text]) => [k, { text }])),
  )
  const [loadState, setLoadState] = useState<{ path: string | null; error: string | null }>({ path: null, error: null })
  const [edit, setEdit] = useState<AssetEditState | null>(null)
  const [pendingDelete, setPendingDelete] = useState<DeleteState | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const loadedRef = useRef(loaded)
  loadedRef.current = loaded
  const prevPageIdRef = useRef(pageId)

  useEffect(() => {
    if (prevPageIdRef.current === pageId) return
    prevPageIdRef.current = pageId
    setSelectedPath(initialSelectedPath ?? SKILL_ENTRY_PATH)
    setDeletedPaths(new Set())
    setSizeByPath({})
    setLoaded(
      Object.fromEntries(Object.entries(initialPreviewTextByPath ?? {}).map(([k, text]) => [k, { text }])),
    )
    setLoadState({ path: null, error: null })
    setEdit(null)
    setPendingDelete(null)
    setReloadNonce(0)
  }, [initialPreviewTextByPath, initialSelectedPath, pageId])

  const assets = useMemo(
    () => rawAssets
      .filter((a) => a.path !== SKILL_ENTRY_PATH && !deletedPaths.has(a.path))
      .map((a) => (sizeByPath[a.path] !== undefined ? { ...a, size: sizeByPath[a.path]! } : a)),
    [deletedPaths, rawAssets, sizeByPath],
  )
  const selectedAsset = useMemo(
    () => (selectedPath === SKILL_ENTRY_PATH ? null : (assets.find((a) => a.path === selectedPath) ?? null)),
    [assets, selectedPath],
  )

  const selectPath = useCallback((path: string) => {
    setSelectedPath(path)
    setEdit(null)
    setLoadState({ path: null, error: null })
  }, [])

  useEffect(() => {
    if (!pageId || !selectedAsset || !isPreviewableBundleAsset(selectedAsset)) return
    if (reloadNonce === 0 && loadedRef.current[selectedAsset.path] !== undefined) return
    const controller = new AbortController()
    setLoadState({ path: selectedAsset.path, error: null })
    fetchPageBundleAssetText(pageId, selectedAsset.path, { sourceMessageId, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return
        setLoaded((cur) => ({ ...cur, [selectedAsset.path]: res }))
        setLoadState({ path: null, error: null })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setLoadState({ path: null, error: formatPagesError(err, m.community_pages_skill_file_load_error()) })
      })
    return () => controller.abort()
  }, [pageId, reloadNonce, selectedAsset, sourceMessageId])

  const retryLoadAsset = useCallback(() => {
    if (!selectedAsset) return
    setLoaded((cur) => {
      const next = { ...cur }
      delete next[selectedAsset.path]
      return next
    })
    setReloadNonce((n) => n + 1)
  }, [selectedAsset])

  const enterAssetEdit = useCallback(() => {
    const entry = selectedAsset ? loaded[selectedAsset.path] : undefined
    if (!canEdit || !selectedAsset || !isPreviewableBundleAsset(selectedAsset) || !entry) return
    setEdit({ draft: entry.text, saving: false, conflictEtag: null })
  }, [canEdit, loaded, selectedAsset])

  const saveAsset = useCallback(async (nextText: string, overrideEtag?: string) => {
    if (!pageId || !selectedAsset || edit?.saving) return
    const ifMatch = overrideEtag ?? loadedRef.current[selectedAsset.path]?.etag ?? selectedAsset.etag
    setEdit((cur) => (cur ? { ...cur, saving: true, conflictEtag: null } : null))
    try {
      const saved = await measureAnalyticsOperation(
        "page.asset_save",
        () => savePageBundleAssetText(pageId, {
          path: selectedAsset.path,
          text: nextText,
          contentType: selectedAsset.contentType,
          ...(ifMatch ? { ifMatch } : {}),
          sourceMessageId,
        }),
        { surface: "page_sheet", target: pageType ?? "skill" },
      )
      setLoaded((cur) => ({ ...cur, [selectedAsset.path]: { text: nextText, etag: saved.etag } }))
      setSizeByPath((cur) => ({ ...cur, [selectedAsset.path]: saved.size }))
      setEdit(null)
      onBundleMutated?.()
      toast.success(m.community_pages_skill_file_saved())
    } catch (err) {
      if (err instanceof PageAssetConflictError) {
        setEdit((cur) => (cur ? { ...cur, saving: false, conflictEtag: err.currentEtag ?? "" } : null))
        toast.error(m.community_pages_doc_updated_elsewhere())
      } else {
        setEdit((cur) => (cur ? { ...cur, saving: false } : null))
        toast.error(formatPagesError(err, m.community_pages_skill_file_save_error()))
      }
    }
  }, [edit?.saving, onBundleMutated, pageId, pageType, selectedAsset, sourceMessageId])

  const reloadConflictAsset = useCallback(async () => {
    if (!pageId || !selectedAsset) return
    try {
      const res = await fetchPageBundleAssetText(pageId, selectedAsset.path, { sourceMessageId })
      setLoaded((cur) => ({ ...cur, [selectedAsset.path]: res }))
      setEdit({ draft: res.text, saving: false, conflictEtag: null })
    } catch (err) {
      toast.error(formatPagesError(err, m.community_pages_skill_file_load_error()))
    }
  }, [pageId, selectedAsset, sourceMessageId])

  const confirmDeleteAsset = useCallback(async () => {
    if (!pageId || !pendingDelete || pendingDelete.deleting) return
    const target = pendingDelete.asset
    setPendingDelete({ asset: target, deleting: true })
    try {
      await measureAnalyticsOperation(
        "page.asset_delete",
        () => deletePageBundleAsset(pageId, target.path, sourceMessageId),
        { surface: "page_sheet", target: pageType ?? "skill" },
      )
      setDeletedPaths((cur) => new Set(cur).add(target.path))
      if (selectedPath === target.path) {
        setSelectedPath(SKILL_ENTRY_PATH)
        setEdit(null)
      }
      setPendingDelete(null)
      onBundleMutated?.()
      toast.success(m.community_pages_skill_file_deleted())
    } catch (err) {
      setPendingDelete({ asset: target, deleting: false })
      toast.error(formatPagesError(err, m.community_pages_skill_file_delete_error()))
    }
  }, [onBundleMutated, pageId, pageType, pendingDelete, selectedPath, sourceMessageId])

  const downloadAsset = useCallback((asset: PageBundleAssetItem) => {
    if (!pageId || typeof document === "undefined") return
    const link = document.createElement("a")
    link.href = buildPageAssetUrl(pageId, asset.path, sourceMessageId)
    link.download = asset.path.slice(asset.path.lastIndexOf("/") + 1) || "file"
    link.rel = "noopener noreferrer"
    document.body.appendChild(link)
    link.click()
    link.remove()
  }, [pageId, sourceMessageId])

  const selectedText = selectedAsset ? loaded[selectedAsset.path]?.text : undefined

  return {
    assets,
    selectedPath,
    selectedAsset,
    selectedText,
    loadingAsset: Boolean(selectedAsset && loadState.path === selectedAsset.path),
    loadError: loadState.error,
    editingAsset: edit !== null,
    draftText: edit?.draft ?? "",
    setDraftText: useCallback((draft: string) => setEdit((cur) => (cur ? { ...cur, draft } : null)), []),
    savingAsset: Boolean(edit?.saving),
    isAssetDirty: Boolean(edit && selectedAsset && edit.draft !== (selectedText ?? "")),
    conflictEtag: edit?.conflictEtag ?? null,
    pendingDeleteAsset: pendingDelete?.asset ?? null,
    setPendingDeleteAsset: useCallback(
      (asset: PageBundleAssetItem | null) => setPendingDelete(asset ? { asset, deleting: false } : null),
      [],
    ),
    deletingAsset: Boolean(pendingDelete?.deleting),
    selectPath,
    retryLoadAsset,
    enterAssetEdit,
    cancelAssetEdit: useCallback(() => setEdit(null), []),
    saveAsset,
    reloadConflictAsset,
    confirmDeleteAsset,
    downloadAsset,
  }
}
