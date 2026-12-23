import { useCallback, useEffect, useRef, useState } from "react"
import { captureApplicationOwner, type ApplicationOwner } from "@/lib/application-owner"
import {
  captureHtmlPreviewHeightOwner,
  readHtmlPreviewHeight,
  readHtmlPreviewMemoryHeight,
  saveHtmlPreviewHeight,
  writeHtmlPreviewMemoryHeight,
  type HtmlPreviewHeightOwner,
} from "@/lib/community/media/html-preview-height-cache"

const DEFAULT_HTML_PREVIEW_HEIGHT = 320

function isOwnerCurrent(token: ReturnType<typeof captureApplicationOwner>): boolean {
  const state = token.owner.lifecycle.get()
  return state.active && state.generation === token.generation
}

export function useHtmlPreviewHeight(
  owner: ApplicationOwner,
  attachmentId: string,
  attachmentUrl: string,
) {
  const [height, setHeight] = useState<number>(
    () => readHtmlPreviewMemoryHeight(owner.queryClient, attachmentId) ?? DEFAULT_HTML_PREVIEW_HEIGHT,
  )
  const measuredLiveRef = useRef(false)
  const persistedOwnerRef = useRef<HtmlPreviewHeightOwner | null>(null)
  const persistedOwnerPendingRef = useRef<Promise<HtmlPreviewHeightOwner | null> | null>(null)

  const resolvePersistedOwner = useCallback(
    (token: ReturnType<typeof captureApplicationOwner>): Promise<HtmlPreviewHeightOwner | null> => {
      if (persistedOwnerRef.current) return Promise.resolve(persistedOwnerRef.current)
      if (!persistedOwnerPendingRef.current) {
        const pending = captureHtmlPreviewHeightOwner(owner.userId, attachmentUrl).then((captured) => {
          if (persistedOwnerPendingRef.current === pending) persistedOwnerPendingRef.current = null
          if (captured && isOwnerCurrent(token)) persistedOwnerRef.current = captured
          return captured
        })
        persistedOwnerPendingRef.current = pending
      }
      return persistedOwnerPendingRef.current
    },
    [attachmentUrl, owner.userId],
  )

  useEffect(() => {
    persistedOwnerRef.current = null
    persistedOwnerPendingRef.current = null
    if (!owner.userId || readHtmlPreviewMemoryHeight(owner.queryClient, attachmentId) !== undefined) return
    let active = true
    const token = captureApplicationOwner(owner)
    if (!isOwnerCurrent(token)) return
    void resolvePersistedOwner(token).then(async (persistedOwner) => {
      if (!active || !persistedOwner || !isOwnerCurrent(token) || measuredLiveRef.current) return
      const persisted = await readHtmlPreviewHeight(persistedOwner, attachmentId, attachmentUrl)
      if (!active || !isOwnerCurrent(token) || measuredLiveRef.current || persisted === null) return
      const clamped = writeHtmlPreviewMemoryHeight(owner.queryClient, attachmentId, persisted)
      setHeight(clamped)
    })
    return () => { active = false }
  }, [attachmentId, attachmentUrl, owner, resolvePersistedOwner])

  const recordHeight = useCallback((rawHeight: number) => {
    measuredLiveRef.current = true
    const clamped = writeHtmlPreviewMemoryHeight(owner.queryClient, attachmentId, rawHeight)
    setHeight(clamped)
    const token = captureApplicationOwner(owner)
    if (!isOwnerCurrent(token)) return
    void resolvePersistedOwner(token).then((persistedOwner) => {
      if (!persistedOwner || !isOwnerCurrent(token)) return
      return saveHtmlPreviewHeight(persistedOwner, attachmentId, attachmentUrl, clamped)
    })
  }, [attachmentId, attachmentUrl, owner, resolvePersistedOwner])

  return { height, recordHeight }
}
