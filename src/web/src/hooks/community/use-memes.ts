"use client"

import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { QueryClientContext, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  BUILTIN_MEMES,
  isBuiltinMemeUrl,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_USER_MEMES,
  type CommunityMemeCreateResponse,
  type CommunityMemeDeleteResponse,
  type CommunityMemeResource,
  type CommunityMemesListResponse,
} from "@alook/shared"
import { apiFetch, toastApiError } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { prepareMemeUpload } from "@/lib/community/memes/meme-media"
import { PERSIST_MAX_AGE_MS } from "@/lib/query-client"
import { communityKeys } from "@/lib/query-keys"

const MEMES_PATH = "/api/community/memes"
const COLLECTED_KEY = [...communityKeys.memes(), "collected"] as const
const MEMES_STALE_TIME_MS = 5 * 60 * 1000
const MAX_WARMED_MEME_IMAGES = 64
const EAGER_WARM_MEME_LIMIT = 20

const warmedMemeImages = new Map<string, HTMLImageElement>()

function warmMemeImages(urls: readonly string[]): void {
  if (typeof Image === "undefined") return
  for (const url of urls) {
    if (!url) continue
    const existing = warmedMemeImages.get(url)
    if (existing) {
      warmedMemeImages.delete(url)
      warmedMemeImages.set(url, existing)
      continue
    }
    const img = new Image()
    img.decoding = "async"
    img.src = url
    void img.decode?.().catch(() => undefined)
    warmedMemeImages.set(url, img)
    if (warmedMemeImages.size > MAX_WARMED_MEME_IMAGES) {
      const oldest = warmedMemeImages.keys().next().value
      if (oldest !== undefined) warmedMemeImages.delete(oldest)
    }
  }
}

type MemeDisplayTarget = { contentType?: string | null; url: string; thumbnailUrl?: string | null }

export function resolveStickerDisplayUrl(item: MemeDisplayTarget): string {
  return item.contentType?.toLowerCase() === "image/jpeg" ? (item.thumbnailUrl ?? item.url) : item.url
}

export function resolveMemePreviewUrl(item: MemeDisplayTarget): string {
  return item.contentType?.toLowerCase() === "image/png" ? item.url : (item.thumbnailUrl ?? item.url)
}

function collectWarmMemeUrls(memes: readonly CommunityMemeResource[] | undefined): string[] {
  const urls: string[] = []
  for (const meme of memes ?? []) {
    if (urls.length >= EAGER_WARM_MEME_LIMIT) break
    urls.push(resolveMemePreviewUrl(meme))
  }
  for (const builtin of BUILTIN_MEMES) {
    if (urls.length >= EAGER_WARM_MEME_LIMIT) break
    urls.push(builtin.url)
  }
  return urls
}

function memesQueryOptions() {
  return {
    queryKey: communityKeys.memes(),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiFetch<CommunityMemesListResponse>(MEMES_PATH, { method: "GET", signal }),
    staleTime: MEMES_STALE_TIME_MS,
    gcTime: PERSIST_MAX_AGE_MS,
    refetchOnWindowFocus: false,
  } as const
}

export function warmMemeImage(url: string): void {
  warmMemeImages([url])
}

export function prefetchMemes(queryClient: QueryClient): Promise<void> {
  warmMemeImages(collectWarmMemeUrls(queryClient.getQueryData<CommunityMemesListResponse>(communityKeys.memes())?.memes))
  return queryClient.query(memesQueryOptions()).then((data) => {
    warmMemeImages(collectWarmMemeUrls(data.memes))
  }).catch(() => undefined)
}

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
    ...memesQueryOptions(),
    enabled,
  })

  useEffect(() => {
    if (!enabled) return
    warmMemeImages(collectWarmMemeUrls(query.data?.memes))
  }, [enabled, query.data?.memes])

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
      if (data.meme) setMemes((list) => upsertMeme(list, data.meme))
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

  return { query, upload, remove, markUsedLocally }
}

export function useSaveAttachmentToMemes(attachmentId: string | undefined, attachmentUrl?: string | null) {
  const queryClient = useContext(QueryClientContext)
  const [saving, setSaving] = useState(false)
  const isBuiltin = isBuiltinMemeUrl(attachmentUrl)
  const subscribe = useCallback((onChange: () => void) => queryClient?.getQueryCache().subscribe(onChange) ?? (() => {}), [queryClient])
  const getSnapshot = useCallback(() => {
    if (!queryClient || !attachmentId || isBuiltin) return false
    const collected = queryClient.getQueryData<Record<string, string>>(COLLECTED_KEY)
    return Boolean(
      (collected && attachmentId in collected)
      || queryClient.getQueryData<CommunityMemesListResponse>(communityKeys.memes())?.memes.some((m) => m.attachmentId === attachmentId),
    )
  }, [attachmentId, isBuiltin, queryClient])
  const saved = useSyncExternalStore(subscribe, getSnapshot, () => false)
  const canSave = Boolean(attachmentId && queryClient && !isBuiltin)

  const save = useCallback(() => {
    if (!attachmentId || !queryClient || isBuiltin || saving || saved) return
    setSaving(true)
    void apiFetch<CommunityMemeCreateResponse>(MEMES_PATH, { method: "POST", body: JSON.stringify({ sourceAttachmentId: attachmentId }) })
      .then((data) => {
        if (data.meme) {
          queryClient.setQueryData<Record<string, string>>(COLLECTED_KEY, (prev) => ({ ...prev, [attachmentId]: data.meme.id, [data.meme.attachmentId]: data.meme.id }))
          queryClient.setQueryData<CommunityMemesListResponse>(communityKeys.memes(), (c) => (c ? { memes: upsertMeme(c.memes, data.meme) } : undefined))
        } else {
          queryClient.setQueryData<Record<string, string>>(COLLECTED_KEY, (prev) => ({ ...prev, [attachmentId]: `builtin:${data.builtinSlug}` }))
        }
        toast(data.deduped ? "Already in Memes" : "Saved to Memes")
      })
      .catch((error) => toastMemeMutationError(error, "Couldn’t save to Memes"))
      .finally(() => setSaving(false))
  }, [attachmentId, isBuiltin, queryClient, saved, saving])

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
