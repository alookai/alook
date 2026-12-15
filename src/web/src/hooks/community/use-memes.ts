"use client"

import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { QueryClientContext, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_USER_MEMES,
  type BuiltinMemeResource,
  type CommunityMemeCreateResponse,
  type CommunityMemeDeleteResponse,
  type CommunityMemeResource,
  type CommunityMemesListResponse,
} from "@alook/shared"
import { apiFetch, toastApiError } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { prepareMemeUpload } from "@/lib/community/memes/meme-media"
import { communityKeys } from "@/lib/query-keys"

const MEMES_PATH = "/api/community/memes"
const COLLECTED_KEY = [...communityKeys.memes(), "collected"] as const

export function isAnimatedMeme(item: { contentType?: string | null; url?: string | null; thumbnailUrl?: string | null }): boolean {
  const mime = item.contentType?.toLowerCase() ?? ""
  return mime === "image/gif" || (mime === "image/webp" && Boolean(item.thumbnailUrl && item.thumbnailUrl !== item.url))
}

function toastMemeMutationError(error: unknown, fallback: string): void {
  if (error instanceof ApiError && error.status === 409) toast.error(`Meme limit reached (max ${MAX_USER_MEMES}). Remove an older sticker first.`)
  else if (error instanceof ApiError && error.status === 413) toast.error("Stickers must be 2 MB or smaller.")
  else toastApiError(error, error instanceof Error ? error.message : fallback)
}

function upsertMeme(list: CommunityMemeResource[], meme: CommunityMemeResource): CommunityMemeResource[] {
  const rest = list.filter((item) => item.id !== meme.id && item.attachmentId !== meme.attachmentId)
  return [meme, ...rest].sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt))
}

export function useMemesPanel(enabled: boolean) {
  const queryClient = useQueryClient()
  const memesKey = communityKeys.memes()
  const setMemes = useCallback(
    (fn: (list: CommunityMemeResource[]) => CommunityMemeResource[]) =>
      queryClient.setQueryData<CommunityMemesListResponse>(memesKey, (c) => ({ memes: fn(c?.memes ?? []) })),
    [memesKey, queryClient],
  )

  const query = useQuery<CommunityMemesListResponse>({
    queryKey: memesKey,
    queryFn: ({ signal }) => apiFetch<CommunityMemesListResponse>(MEMES_PATH, { method: "GET", signal }),
    enabled, staleTime: 5 * 60 * 1000, gcTime: 30 * 60 * 1000,
  })

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareMemeUpload(file)
      const body = new FormData()
      body.append("file", prepared.file)
      if (prepared.thumbnailBlob && prepared.thumbnailBlob.size <= MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
        const ext = prepared.thumbnailBlob.type === "image/jpeg" ? "jpg" : prepared.thumbnailBlob.type === "image/png" ? "png" : "webp"
        body.append("thumbnail", prepared.thumbnailBlob, `thumbnail.${ext}`)
      }
      if (prepared.width > 0) body.append("width", String(Math.round(prepared.width)))
      if (prepared.height > 0) body.append("height", String(Math.round(prepared.height)))
      return apiFetch<CommunityMemeCreateResponse>(MEMES_PATH, { method: "POST", body })
    },
    onSuccess: (data) => {
      setMemes((list) => upsertMeme(list, data.meme))
      toast(data.deduped ? "Already in Memes" : "Added to Memes")
    },
    onError: (error) => toastMemeMutationError(error, "Couldn’t upload sticker"),
  })

  const remove = useMutation({
    mutationFn: (id: string) => apiFetch<CommunityMemeDeleteResponse>(`${MEMES_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onMutate: (id) => {
      const previous = queryClient.getQueryData<CommunityMemesListResponse>(memesKey)
      const previousCollected = queryClient.getQueryData<Record<string, string>>(COLLECTED_KEY)
      if (previous) setMemes((list) => list.filter((m) => m.id !== id))
      if (previousCollected) {
        queryClient.setQueryData<Record<string, string>>(COLLECTED_KEY, Object.fromEntries(Object.entries(previousCollected).filter(([, memeId]) => memeId !== id)))
      }
      return { previous, previousCollected }
    },
    onSuccess: () => toast("Meme removed"),
    onError: (error, _id, ctx) => {
      if (ctx?.previous) queryClient.setQueryData(memesKey, ctx.previous)
      if (ctx?.previousCollected) queryClient.setQueryData(COLLECTED_KEY, ctx.previousCollected)
      toastApiError(error, "Couldn’t remove meme")
    },
  })

  const markUsedLocally = useCallback((id: string) => {
    setMemes((list) => {
      const target = list.find((item) => item.id === id)
      return target ? [{ ...target, lastUsedAt: Date.now() }, ...list.filter((item) => item.id !== id)] : list
    })
  }, [setMemes])

  const [sendingBuiltinSlug, setSendingBuiltinSlug] = useState<string | null>(null)
  const builtinAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => { builtinAbortRef.current?.abort() }, [])

  const sendBuiltin = useCallback(async (meme: BuiltinMemeResource, onReady: (file: File) => void) => {
    if (builtinAbortRef.current) return
    const controller = new AbortController()
    builtinAbortRef.current = controller
    setSendingBuiltinSlug(meme.slug)
    try {
      const res = await fetch(meme.url, { signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const bytes = await res.arrayBuffer()
      if (bytes.byteLength === 0) throw new Error("Empty sticker")
      onReady(new File([bytes], `${meme.slug}.gif`, { type: meme.contentType }))
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("Couldn’t send sticker")
    } finally {
      if (builtinAbortRef.current === controller) {
        builtinAbortRef.current = null
        setSendingBuiltinSlug(null)
      }
    }
  }, [])

  return { query, upload, remove, markUsedLocally, sendingBuiltinSlug, sendBuiltin }
}

export function useSaveAttachmentToMemes(attachmentId: string | undefined) {
  const queryClient = useContext(QueryClientContext)
  const [saving, setSaving] = useState(false)
  const subscribe = useCallback((onChange: () => void) => queryClient?.getQueryCache().subscribe(onChange) ?? (() => {}), [queryClient])
  const getSnapshot = useCallback(() => {
    if (!queryClient || !attachmentId) return false
    const collected = queryClient.getQueryData<Record<string, string>>(COLLECTED_KEY)
    return Boolean(
      (collected && attachmentId in collected)
      || queryClient.getQueryData<CommunityMemesListResponse>(communityKeys.memes())?.memes.some((m) => m.attachmentId === attachmentId),
    )
  }, [attachmentId, queryClient])
  const saved = useSyncExternalStore(subscribe, getSnapshot, () => false)
  const canSave = Boolean(attachmentId && queryClient)

  const save = useCallback(() => {
    if (!attachmentId || !queryClient || saving || saved) return
    setSaving(true)
    void apiFetch<CommunityMemeCreateResponse>(MEMES_PATH, { method: "POST", body: JSON.stringify({ sourceAttachmentId: attachmentId }) })
      .then((data) => {
        queryClient.setQueryData<Record<string, string>>(COLLECTED_KEY, (prev) => ({ ...prev, [attachmentId]: data.meme.id, [data.meme.attachmentId]: data.meme.id }))
        queryClient.setQueryData<CommunityMemesListResponse>(communityKeys.memes(), (c) => (c ? { memes: upsertMeme(c.memes, data.meme) } : undefined))
        toast(data.deduped ? "Already in Memes" : "Saved to Memes")
      })
      .catch((error) => toastMemeMutationError(error, "Couldn’t save to Memes"))
      .finally(() => setSaving(false))
  }, [attachmentId, queryClient, saved, saving])

  return { canSave, saved, saving, save }
}

export function useTouchLongPress(delayMs = 450) {
  const ref = useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false })
  const clear = useCallback(() => {
    if (!ref.current.timer) return
    clearTimeout(ref.current.timer)
    ref.current.timer = null
  }, [])
  useEffect(() => clear, [clear])
  const start = useCallback((onFire: () => void) => {
    ref.current.fired = false
    clear()
    ref.current.timer = setTimeout(() => { ref.current.fired = true; onFire() }, delayMs)
  }, [clear, delayMs])
  const consumeFired = useCallback(() => { const fired = ref.current.fired; ref.current.fired = false; return fired }, [])
  return { start, clear, consumeFired }
}
