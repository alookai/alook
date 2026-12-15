"use client"

import { useCallback, useContext, useEffect, useState } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { collectUserMeme, memeLimitOrSizeErrorMessage } from "@/lib/community/memes/api"
import {
  peekMemeObjectUrl,
  recordSessionCollectedMemeId,
  resolveMemeObjectUrl,
  sessionCollectedMemeIdsStore,
} from "@/lib/community/memes/meme-cache"
import type { CommunityMemeResource, MemesListResponse } from "@/lib/community/memes/types"

export function toastMemeMutationError(error: unknown, fallback: string): void {
  const specific = memeLimitOrSizeErrorMessage(error)
  if (specific) toast.error(specific)
  else toastApiError(error, error instanceof Error ? error.message : fallback)
}

export function upsertMemeInList(
  current: MemesListResponse | undefined,
  meme: CommunityMemeResource,
): MemesListResponse {
  const rest = (current?.memes ?? []).filter(
    (item) => item.id !== meme.id && item.attachmentId !== meme.attachmentId,
  )
  return {
    memes: [meme, ...rest].sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt)),
  }
}

export function useSaveAttachmentToMemes(attachmentId: string | undefined): {
  canSave: boolean
  saved: boolean
  saving: boolean
  save: () => void
} {
  const queryClient = useContext(QueryClientContext)
  const [saving, setSaving] = useState(false)
  const sessionSaved = useSelector(sessionCollectedMemeIdsStore, (ids) => (
    attachmentId ? ids.has(attachmentId) : false
  ))
  const cachedList = queryClient?.getQueryData<MemesListResponse>(communityKeys.memes())
  const saved = Boolean(
    attachmentId && (sessionSaved || cachedList?.memes.some((meme) => meme.attachmentId === attachmentId)),
  )
  const canSave = Boolean(attachmentId && queryClient)

  const save = useCallback(() => {
    if (!attachmentId || !queryClient || saving || saved) return
    setSaving(true)
    void collectUserMeme({ sourceAttachmentId: attachmentId })
      .then((data) => {
        recordSessionCollectedMemeId(attachmentId)
        recordSessionCollectedMemeId(data.meme.attachmentId)
        queryClient.setQueryData<MemesListResponse>(communityKeys.memes(), (current) => (
          upsertMemeInList(current, data.meme)
        ))
        toast(data.deduped ? "Already in Memes" : "Saved to Memes")
      })
      .catch((error) => toastMemeMutationError(error, "Couldn’t save to Memes"))
      .finally(() => setSaving(false))
  }, [attachmentId, queryClient, saved, saving])

  return { canSave, saved, saving, save }
}

export function useCachedMemeUrl(url: string | null | undefined, enabled = true): string {
  const [resolvedEntry, setResolvedEntry] = useState<{ url: string; src: string } | null>(() => {
    const hit = url ? peekMemeObjectUrl(url) : null
    return url && hit ? { url, src: hit } : null
  })

  useEffect(() => {
    if (!url || !enabled || peekMemeObjectUrl(url)) return
    const controller = new AbortController()
    let active = true
    void resolveMemeObjectUrl(url, controller.signal).then((nextUrl) => {
      if (active) setResolvedEntry({ url, src: nextUrl })
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [enabled, url])

  if (!url) return ""
  if (!enabled) return url
  return resolvedEntry?.url === url ? resolvedEntry.src : (peekMemeObjectUrl(url) ?? url)
}
