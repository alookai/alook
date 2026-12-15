"use client"

import { useCallback, useEffect, useRef } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import {
  deleteUserMeme,
  fetchUserMemes,
  updateUserMemeTag,
  uploadUserMeme,
} from "@/lib/community/memes/api"
import { putCachedMemeBlob, recordSessionCollectedMemeId } from "@/lib/community/memes/meme-cache"
import { prepareMemeUpload } from "@/lib/community/memes/meme-media"
import { normalizeMemeTag, type MemesListResponse } from "@/lib/community/memes/types"
import { toastMemeMutationError, upsertMemeInList } from "./use-meme-actions"

const MEMES_STALE_TIME_MS = 5 * 60 * 1000
const MEMES_GC_TIME_MS = 30 * 60 * 1000

export function useMemesPanel(enabled: boolean) {
  const queryClient = useQueryClient()
  const memesKey = communityKeys.memes()

  const query = useQuery<MemesListResponse>({
    queryKey: memesKey,
    queryFn: ({ signal }) => fetchUserMemes({ signal }),
    enabled,
    staleTime: MEMES_STALE_TIME_MS,
    gcTime: MEMES_GC_TIME_MS,
  })

  const upload = useMutation({
    mutationFn: async (input: { file: File; tag?: string }) => {
      const prepared = await prepareMemeUpload(input.file)
      const result = await uploadUserMeme({
        file: prepared.file,
        thumbnailBlob: prepared.thumbnailBlob,
        width: prepared.width,
        height: prepared.height,
        tag: input.tag,
      })
      void putCachedMemeBlob(result.meme.url, prepared.file)
      if (result.meme.thumbnailUrl && prepared.thumbnailBlob) {
        void putCachedMemeBlob(result.meme.thumbnailUrl, prepared.thumbnailBlob)
      }
      return result
    },
    onSuccess: (data) => {
      recordSessionCollectedMemeId(data.meme.attachmentId)
      queryClient.setQueryData<MemesListResponse>(memesKey, (current) => upsertMemeInList(current, data.meme))
      toast(data.deduped ? "Already in Memes" : "Added to Memes")
    },
    onError: (error) => toastMemeMutationError(error, "Couldn’t upload sticker"),
  })

  const updateTag = useMutation({
    mutationFn: (input: { id: string; tag: string }) => updateUserMemeTag(input),
    onMutate: async (input) => {
      const previous = queryClient.getQueryData<MemesListResponse>(memesKey)
      if (previous) {
        const nextTag = normalizeMemeTag(input.tag)
        queryClient.setQueryData<MemesListResponse>(memesKey, {
          memes: previous.memes.map((meme) => (meme.id === input.id ? { ...meme, tag: nextTag } : meme)),
        })
      }
      return { previous }
    },
    onSuccess: (data) => {
      queryClient.setQueryData<MemesListResponse>(memesKey, (current) => (
        current
          ? { memes: current.memes.map((meme) => (meme.id === data.meme.id ? data.meme : meme)) }
          : { memes: [data.meme] }
      ))
    },
    onError: (error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(memesKey, context.previous)
      toastApiError(error, "Couldn’t update tag")
    },
  })

  const remove = useMutation({
    mutationFn: (id: string) => deleteUserMeme(id),
    onMutate: async (id) => {
      const previous = queryClient.getQueryData<MemesListResponse>(memesKey)
      if (previous) {
        queryClient.setQueryData<MemesListResponse>(memesKey, {
          memes: previous.memes.filter((meme) => meme.id !== id),
        })
      }
      return { previous }
    },
    onSuccess: () => toast("Meme removed"),
    onError: (error, _id, context) => {
      if (context?.previous) queryClient.setQueryData(memesKey, context.previous)
      toastApiError(error, "Couldn’t remove meme")
    },
  })

  const markUsedLocally = useCallback((memeId: string) => {
    const now = Date.now()
    queryClient.setQueryData<MemesListResponse>(memesKey, (current) => {
      const target = current?.memes.find((item) => item.id === memeId)
      if (!current || !target) return current
      return { memes: [{ ...target, lastUsedAt: now }, ...current.memes.filter((item) => item.id !== memeId)] }
    })
  }, [memesKey, queryClient])

  return { query, upload, updateTag, remove, markUsedLocally }
}

export function useTouchLongPress(onLongPress: () => void, delayMs = 450) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const triggeredRef = useRef(false)
  const callbackRef = useRef(onLongPress)

  useEffect(() => {
    callbackRef.current = onLongPress
  }, [onLongPress])

  const clear = useCallback(() => {
    if (!timerRef.current) return
    clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])

  useEffect(() => clear, [clear])

  const start = useCallback(() => {
    triggeredRef.current = false
    clear()
    timerRef.current = setTimeout(() => {
      triggeredRef.current = true
      callbackRef.current()
    }, delayMs)
  }, [clear, delayMs])

  const consumeTriggered = useCallback(() => {
    const wasTriggered = triggeredRef.current
    triggeredRef.current = false
    return wasTriggered
  }, [])

  return { start, clear, consumeTriggered }
}
