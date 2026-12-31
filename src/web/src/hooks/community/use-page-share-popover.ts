"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { copyTextToClipboard } from "@/lib/clipboard"
import {
  fetchPageShareState,
  updatePageShareState,
  type PageShareState,
} from "@/lib/community/media/open-artifact"

export function usePageSharePopover(pageId: string, options?: { enabled?: boolean }) {
  const canLoadShare = options?.enabled ?? true
  const [open, setOpen] = useState(false)
  const [share, setShare] = useState<PageShareState | null>(null)
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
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
        setError(err instanceof Error && err.message ? err.message : "Could not load share settings")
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
      setShare(updated)
      toast(nextPublic ? "Public link enabled" : "Public link turned off")
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : "Could not update share setting"
      setError(message)
      toast.error(message)
    } finally {
      setPending(false)
    }
  }, [pageId])

  const handleCopy = useCallback(async () => {
    if (!share?.shareUrl) return
    try {
      await copyTextToClipboard(share.shareUrl)
      setCopied(true)
      toast("Link copied")
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error("Could not copy link")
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
    handleOpenChange,
    handleToggle,
    handleCopy,
  }
}
