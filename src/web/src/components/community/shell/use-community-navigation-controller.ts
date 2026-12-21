"use client"

import { prepareNavigationMetadata } from "@/lib/community/navigation/navigation-metadata"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import { flushSync } from "react-dom"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import { useCommunityApplicationHref } from "@/hooks/community/use-community-application-location"
import { isCommunityApplicationPath } from "@/lib/community/navigation/application-route"
import { commitCommunityApplicationHistory, type DesktopHistorySlot } from "@/lib/community/navigation/application-location"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { useQueryClient } from "@tanstack/react-query"
import {
  commitLatestNavigationIntent,
  createNavigationIntentGate,
  supersedeNavigationIntent,
} from "@/lib/community/navigation/navigation-intent"
import {
  isPublishedNonStructuralCommit,
  isStructuralFrameCommit,
  normalizeCommunityHref,
  type CommunityCommittedFrame,
} from "@/lib/community/navigation/community-route"
import type { CommunityNavigationController } from "@/contexts/community/route-frame"
export type { CommunityNavigationController } from "@/contexts/community/route-frame"

export function hasPendingParentReturn({ entryIntent, navigationPending, pendingHref }: Pick<CommunityNavigationController, "entryIntent" | "navigationPending" | "pendingHref">) {
  return navigationPending && pendingHref !== null && entryIntent?.resume === true
    && normalizeCommunityHref(entryIntent.href).href === normalizeCommunityHref(pendingHref).href
}

export function useCommunityNavigationController(
  committedFrame: CommunityCommittedFrame,
): CommunityNavigationController & { pushDesktopTab: (href: string, slot: DesktopHistorySlot | null) => void } {
  const router = useRouter()
  const applicationNavigation = useContext(CommunityApplicationNavigation)
  const publishedHref = useCommunityApplicationHref()
  const queryClient = useQueryClient()
  const gateRef = useRef(createNavigationIntentGate())
  const mountedRef = useRef(false)
  useLayoutEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const committedFrameRef = useRef(committedFrame)
  useLayoutEffect(() => { committedFrameRef.current = committedFrame }, [committedFrame])
  const settledIntentRef = useRef<{
    revision: number
    frameRevision: number
    href: string
  } | null>(null)
  const captureIntent = useCallback<CommunityNavigationController["captureIntent"]>((options) => {
    const pendingCommit = options !== undefined && "pendingCommitHref" in options
    const revision = gateRef.current.revision + (options && "nextCommitHref" in options ? 1 : 0)
    const frameRevision = committedFrameRef.current.revision
    const target = options ? normalizeCommunityHref("pendingCommitHref" in options
      ? options.pendingCommitHref : options.nextCommitHref) : null
    const targetHref = target?.href ?? null
    const targetRevision = frameRevision + (target !== null
      && target.leafKey !== committedFrameRef.current.leafKey ? 1 : 0)
    return () => {
      if (!mountedRef.current) return false
      if (revision === gateRef.current.revision && (frameRevision === committedFrameRef.current.revision
        || target !== null && targetRevision === committedFrameRef.current.revision
          && target?.leafKey === committedFrameRef.current.leafKey)) return true
      const settled = settledIntentRef.current
      return targetHref !== null && settled !== null
        && settled.revision === revision && gateRef.current.revision === revision + 1
        && settled.frameRevision === targetRevision
        && settled.frameRevision === committedFrameRef.current.revision
        && settled.href === targetHref
        && (pendingCommit
          ? committedFrameRef.current.leafKey === target?.leafKey
          : committedFrameRef.current.href === targetHref)
    }
  }, [])
  const pendingBaselineRevisionRef = useRef(committedFrame.revision)
  const pendingBaselineLeafRef = useRef(committedFrame.leafKey)
  const pendingState = useCreateAtom(false)
  const [navigationPending, setNavigationPending] = useAtom(pendingState)
  const [pendingHref, setPendingHref] = useAtom(useCreateAtom<string | null>(null))
  const [entryIntent, setEntryIntent] = useAtom(useCreateAtom<{ href: string; resume?: boolean } | null>(null))

  const cancelPendingNavigation = useCallback(() => {
    supersedeNavigationIntent(gateRef.current)
    if (pendingState.get()) setEntryIntent(null)
    setNavigationPending(false)
    setPendingHref(null)
  }, [pendingState, setEntryIntent, setNavigationPending, setPendingHref])

  const publishedHrefRef = useLatestRef(publishedHref)
  const captureEntryIntent = useCallback((href: string, resume = false) => {
    const noop = href === publishedHrefRef.current && !pendingState.get()
    const search = new URLSearchParams(normalizeCommunityHref(href).search)
    if (!noop || resume || search.has("seq")) {
      setEntryIntent({ href, ...(resume ? { resume: true } : {}) })
    }
    return noop
  }, [pendingState, publishedHrefRef, setEntryIntent])

  useEffect(() => {
    if (pendingHref === null) return
    const target = normalizeCommunityHref(pendingHref)
    const settled = target.leafKey === pendingBaselineLeafRef.current
      ? isPublishedNonStructuralCommit(committedFrame, publishedHref, pendingHref)
      : isStructuralFrameCommit({
          committedFrame,
          targetHref: pendingHref,
          baselineRevision: pendingBaselineRevisionRef.current,
        })
    if (!settled || !isPublishedNonStructuralCommit(committedFrame, publishedHref, pendingHref)) return
    settledIntentRef.current = {
      revision: gateRef.current.revision,
      frameRevision: committedFrame.revision,
      href: target.href,
    }
    supersedeNavigationIntent(gateRef.current)
    setNavigationPending(false)
    setPendingHref(null)
  }, [committedFrame, pendingHref, publishedHref, setNavigationPending, setPendingHref])

  useEffect(() => {
    if (typeof window === "undefined") return
    const onPopState = () => { setEntryIntent(null); cancelPendingNavigation() }
    window.addEventListener("popstate", onPopState)
    return () => {
      window.removeEventListener("popstate", onPopState)
    }
  }, [cancelPendingNavigation, setEntryIntent])

  const submitNavigation = useCallback((submit: () => void, isCurrent?: () => boolean) => {
    if (isCurrent && !isCurrent()) return
    const revision = gateRef.current.revision
    try {
      submit()
    } catch (error) {
      if (revision === gateRef.current.revision) cancelPendingNavigation()
      throw error
    }
  }, [cancelPendingNavigation])

  const usesInAppHistory = useCallback((href: string) => {
    if (!applicationNavigation || typeof window === "undefined" || !window.location?.href) {
      return false
    }
    try {
      const url = new URL(href, window.location.href)
      return url.origin === window.location.origin && isCommunityApplicationPath(url.pathname)
    } catch {
      return false
    }
  }, [applicationNavigation])

  const pushDesktopTab = useCallback((href: string, slot: DesktopHistorySlot | null) => {
    if (!usesInAppHistory(href)) return
    cancelPendingNavigation()
    settledIntentRef.current = null
    const search = new URLSearchParams(normalizeCommunityHref(href).search)
    setEntryIntent(search.has("seq") ? { href } : null)
    void prepareNavigationMetadata(queryClient, href)
    submitNavigation(() => commitCommunityApplicationHistory("push", href, slot))
  }, [cancelPendingNavigation, queryClient, setEntryIntent, submitNavigation, usesInAppHistory])

  const push = useCallback((...args: Parameters<typeof router.push>) => {
    const [href] = args
    if (captureEntryIntent(href)) { settledIntentRef.current = null; return }
    void prepareNavigationMetadata(queryClient, href)
    supersedeNavigationIntent(gateRef.current)
    const isCurrent = captureIntent({ pendingCommitHref: href })
    pendingBaselineRevisionRef.current = committedFrameRef.current.revision
    pendingBaselineLeafRef.current = committedFrameRef.current.leafKey
    if (usesInAppHistory(href)) {
      if (pendingState.get()) {
        setNavigationPending(false)
        setPendingHref(null)
      }
      submitNavigation(() => router.push(...args), isCurrent)
      return
    }
    flushSync(() => {
      setNavigationPending(true)
      setPendingHref(href)
    })
    submitNavigation(() => router.push(...args), isCurrent)
  }, [captureEntryIntent, captureIntent, pendingState, queryClient, router, setNavigationPending, setPendingHref, submitNavigation, usesInAppHistory])

  const pushImmediate = useCallback((href: string, prepare?: () => void) => {
    if (captureEntryIntent(href)) { settledIntentRef.current = null; prepare?.(); return }
    if (prepare) prepare()
    else void prepareNavigationMetadata(queryClient, href)
    supersedeNavigationIntent(gateRef.current)
    const isCurrent = captureIntent({ pendingCommitHref: href })
    pendingBaselineRevisionRef.current = committedFrameRef.current.revision
    pendingBaselineLeafRef.current = committedFrameRef.current.leafKey
    if (usesInAppHistory(href)) {
      if (pendingState.get()) {
        setNavigationPending(false)
        setPendingHref(null)
      }
      submitNavigation(() => router.push(href), isCurrent)
      return
    }
    flushSync(() => {
      setNavigationPending(true)
      setPendingHref(href)
    })
    submitNavigation(() => router.push(href), isCurrent)
  }, [captureEntryIntent, captureIntent, pendingState, queryClient, router, setNavigationPending, setPendingHref, submitNavigation, usesInAppHistory])

  const replace = useCallback((href: string, options?: { resume?: boolean }) => {
    if (captureEntryIntent(href, options?.resume)) { settledIntentRef.current = null; return }
    void prepareNavigationMetadata(queryClient, href)
    supersedeNavigationIntent(gateRef.current)
    pendingBaselineRevisionRef.current = committedFrameRef.current.revision
    pendingBaselineLeafRef.current = committedFrameRef.current.leafKey
    if (usesInAppHistory(href)) {
      if (pendingState.get()) {
        setNavigationPending(false)
        setPendingHref(null)
      }
      submitNavigation(() => router.replace(href))
      return
    }
    setNavigationPending(true)
    setPendingHref(href)
    submitNavigation(() => router.replace(href))
  }, [captureEntryIntent, pendingState, queryClient, router, setNavigationPending, setPendingHref, submitNavigation, usesInAppHistory])

  const resolveAndPush = useCallback(async (resolve: () => Promise<string>) => {
    pendingBaselineRevisionRef.current = committedFrameRef.current.revision
    pendingBaselineLeafRef.current = committedFrameRef.current.leafKey
    setNavigationPending(true)
    setPendingHref(null)
    const operation = commitLatestNavigationIntent(gateRef.current, resolve, (href) => {
        if (href === publishedHrefRef.current) {
          setNavigationPending(false)
          setPendingHref(null)
          return
        }
        setEntryIntent({ href })
        void prepareNavigationMetadata(queryClient, href)
        if (usesInAppHistory(href)) {
          setNavigationPending(false)
          setPendingHref(null)
          router.push(href)
          return
        }
        setPendingHref(href)
        router.push(href)
    })
    const revision = gateRef.current.revision
    try {
      return await operation
    } catch (error) {
      if (gateRef.current.revision === revision) {
        setNavigationPending(false)
        setPendingHref(null)
      }
      throw error
    }
  }, [publishedHrefRef, queryClient, router, setEntryIntent, setNavigationPending, setPendingHref, usesInAppHistory])

  return useMemo(() => ({
    entryIntent,
    captureIntent,
    publishedHref,
    navigationPending,
    pendingHref,
    pushDesktopTab,
    push,
    pushImmediate,
    replace,
    resolveAndPush,
    cancelPendingNavigation,
  }), [
    entryIntent,
    captureIntent,
    publishedHref,
    navigationPending,
    pendingHref,
    pushDesktopTab,
    push,
    pushImmediate,
    replace,
    resolveAndPush,
    cancelPendingNavigation,
  ])
}
