"use client"

import * as m from "#paraglide/messages"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { copyTextToClipboard } from "@/lib/clipboard"
import {
  fetchPageShareState,
  formatPagesError,
  updatePageShareState,
  type PageShareState,
} from "@/lib/community/media/open-artifact"
import { revokePageShareWriter } from "@/lib/community/media/page-bundle-api"

export function usePageSharePopover(pageId: string, options?: { enabled?: boolean }) {
  const canLoadShare = options?.enabled ?? true
  const [open, setOpen] = useState(false)
  const [share, setShare] = useState<PageShareState | null>(null)
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [revokingUserIds, setRevokingUserIds] = useState<readonly string[]>([])
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadControllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      loadControllerRef.current?.abort()
    }
  }, [])

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen)
    if (!nextOpen || !canLoadShare || share !== null || loading) return
    loadControllerRef.current?.abort()
    const controller = new AbortController()
    loadControllerRef.current = controller
    setLoading(true)
    setError(null)
    fetchPageShareState(pageId, { signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return
        setShare(next)
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setError(formatPagesError(err, m.community_pages_share_load_error()))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
  }, [canLoadShare, loading, pageId, share])

  const handleToggle = useCallback(async (nextPublic: boolean) => {
    setPending(true)
    setError(null)
    try {
      const updated = await updatePageShareState(pageId, nextPublic)
      setShare((current) => ({
        ...updated,
        ...(updated.writers === undefined && current?.writers ? { writers: current.writers } : {}),
      }))
      toast(nextPublic ? m.community_pages_share_public_enabled() : m.community_pages_share_public_disabled())
    } catch (err) {
      const message = formatPagesError(err, m.community_pages_share_update_error())
      setError(message)
      toast.error(message)
    } finally {
      setPending(false)
    }
  }, [pageId])

  const handleRevokeWriter = useCallback(async (userId: string) => {
    if (revokingUserIds.includes(userId)) return
    setRevokingUserIds((current) => [...current, userId])
    setError(null)
    try {
      const result = await measureAnalyticsOperation(
        "page.writer_revoke",
        () => revokePageShareWriter(pageId, userId),
        { surface: "page_share" },
      )
      setShare((current) => (current ? { ...current, writers: result.writers } : current))
    } catch (err) {
      const message = formatPagesError(err, m.community_pages_share_revoke_error())
      setError(message)
      toast.error(message)
    } finally {
      setRevokingUserIds((current) => current.filter((id) => id !== userId))
    }
  }, [pageId, revokingUserIds])

  const handleCopy = useCallback(async () => {
    if (!share?.shareUrl) return
    try {
      await copyTextToClipboard(share.shareUrl)
      setCopied(true)
      toast(m.tools_shell_link_copied())
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error(m.community_pages_share_copy_error())
    }
  }, [share?.shareUrl])

  return {
    open,
    share,
    loading,
    pending,
    copied,
    error,
    publicAccess: share?.publicAccess ?? false,
    shareUrl: share?.shareUrl ?? null,
    writers: share?.writers ?? [],
    revokingUserIds,
    handleOpenChange,
    handleToggle,
    handleCopy,
    handleRevokeWriter,
  }
}
