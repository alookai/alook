"use client"

import { createStore } from "@tanstack/react-store";
import { useCallback, useEffect, useLayoutEffect, useRef, useMemo } from "react"
import { hasWorkTurnEmbed } from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCommunityViewSource } from "./use-community-view-source"
import { useQueryClient } from "@tanstack/react-query"
import { useCurrentUser } from "@/contexts/community/current-user"
import {
  confirmReadSurface,
  registerReadSurface,
  releaseReadSurface,
  resumeReadCoordinator,
  submitReadIntentGeneration,
} from "./read-coordinator"
import {
  promoteInboxReadReservation,
  registerInboxReadReservationSurface,
  releaseInboxReadReservationSurface,
  takeInboxReadReservationNegative,
  type InboxReadCandidate,
  type InboxReadReservationLease,
} from "./inbox-read-reservation"

import {
  COMPOSER_OCCLUSION_ATTR,
  MESSAGE_ID_SELECTOR,
  MESSAGE_LIST_CONTENT_SELECTOR,
  MESSAGE_ROWS_SELECTOR,
  READ_OBSERVATION_PAUSED_ATTR,
  READ_POSITION_READY_ATTR,
  THREAD_PARENT_SELECTOR,
  queryMessageBodyById,
} from "@/lib/community/navigation/conversation-dom-contract"

const READ_VISIBILITY_THRESHOLD = 0.2
const READ_OBSERVER_THRESHOLDS = [0, 0.01, 0.02, 0.05, 0.1, READ_VISIBILITY_THRESHOLD]

function isIntersectionEntryReadVisible(
  entry: IntersectionObserverEntry,
): boolean {
  if (!entry.isIntersecting) return false
  if (entry.intersectionRatio >= READ_VISIBILITY_THRESHOLD) return true
  const targetRect = entry.boundingClientRect
  const intersectionRect = entry.intersectionRect
  const rootBounds = entry.rootBounds
  if (!targetRect || !intersectionRect || !rootBounds) return false
  if (targetRect.height <= 0 || rootBounds.height <= 0 || intersectionRect.height <= 0) return false
  if (targetRect.width !== undefined && targetRect.width <= 0) return false
  if (intersectionRect.width !== undefined && intersectionRect.width <= 0) return false
  if (targetRect.height <= rootBounds.height) return false
  const referenceHeight = Math.min(targetRect.height, rootBounds.height)
  return referenceHeight > 0 && intersectionRect.height >= referenceHeight * READ_VISIBILITY_THRESHOLD
}

function isParentLayerPaused(scrollRootEl: HTMLElement) {
  const parentLayer = scrollRootEl.closest(THREAD_PARENT_SELECTOR)
  return Boolean(
    parentLayer?.hasAttribute("inert")
    || parentLayer?.hasAttribute(READ_OBSERVATION_PAUSED_ATTR),
  )
}

function readPresentationReadable(scrollRootEl: HTMLElement) {
  if (isParentLayerPaused(scrollRootEl)) return false
  if (scrollRootEl.closest("[inert], [aria-hidden='true']")) return false
  const content = scrollRootEl.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
  if (!content) return true
  return content.getAttribute("aria-hidden") === "false"
    && !content.hasAttribute("inert")
    && content.getAttribute(READ_POSITION_READY_ATTR) !== "false"
}

export type ReadCandidate = {
  id: string
  seq?: number
  authorId?: string
  createdAt?: string
}

type Lifecycle = "pending" | "ready" | "error"

export type ScrollRootElSource =
  | HTMLElement
  | null
  | {
      get: () => HTMLElement | null
      subscribe: (listener: () => void) => { unsubscribe: () => void }
    }

function isScrollRootAtom(
  source: ScrollRootElSource,
): source is Exclude<ScrollRootElSource, HTMLElement | null> {
  return source !== null && typeof source === "object" && "get" in source && "subscribe" in source
}

function resolveScrollRootEl(source: ScrollRootElSource): HTMLElement | null {
  return isScrollRootAtom(source) ? source.get() : source
}

export function useTimelineReadObserver({
  channelId,
  messages,
  scrollRootEl: scrollRootSource,
  snapshotStatus,
  feedStatus,
  tailAttached,
  confirmedSeq,
  catchUp,
  includeOwnWorkTurns = false,
}: {
  channelId: string | null | undefined
  messages: ReadCandidate[]
  scrollRootEl: ScrollRootElSource
  snapshotStatus: Lifecycle
  feedStatus: Lifecycle
  tailAttached: boolean
  confirmedSeq: number
  catchUp: () => Promise<unknown>
  includeOwnWorkTurns?: boolean
}) {
  const queryClient = useQueryClient()
  const currentUser = useCurrentUser()
  const source = useCommunityViewSource(`read-observer:${channelId}`, !!channelId)
  const protocol = useMemo(() => ({ scope: [queryClient, channelId, currentUser.id], store: createStore({ visibleIds: new Set<string>() as ReadonlySet<string>, ready: false, candidate: null as InboxReadCandidate | null, started: new Set<string>() as ReadonlySet<string>, settled: new Set<string>() as ReadonlySet<string> }) }), [queryClient, channelId, currentUser.id]).store
  const readLeaseRef = useRef<ReturnType<typeof registerReadSurface> | null>(null)
  const reservationLeaseRef = useRef<InboxReadReservationLease | null>(null)
  const setCandidate = useCallback(
    (candidate: InboxReadCandidate | null) => protocol.setState((state) => (state.candidate === candidate ? state : { ...state, candidate })),
    [protocol],
  )
  const classifyCandidateRef = useRef<() => void>(() => undefined)
  const cancelScheduledClassifyRef = useRef<(() => void) | null>(null)
  const syncBindingsRef = useRef<(() => void) | null>(null)
  const scrollRootElRef = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    scrollRootElRef.current = resolveScrollRootEl(scrollRootSource)
    if (!isScrollRootAtom(scrollRootSource)) return
    const sub = scrollRootSource.subscribe(() => {
      scrollRootElRef.current = scrollRootSource.get()
    })
    return () => sub.unsubscribe()
  }, [scrollRootSource])
  useLayoutEffect(() => {
    protocol.setState((state) => ({ ...state, visibleIds: new Set(messages.map((message) => message.id)), ready: snapshotStatus === "ready" && feedStatus === "ready" }))
  }, [feedStatus, messages, snapshotStatus, protocol])

  useLayoutEffect(() => {
    setCandidate(null)
    if (!channelId) return
    let scheduledFrame: number | null = null
    let scheduledTimeout: ReturnType<typeof setTimeout> | null = null
    let microtaskToken = 0
    const cancelScheduledClassify = () => {
      microtaskToken += 1
      if (scheduledFrame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scheduledFrame)
        scheduledFrame = null
      }
      if (scheduledTimeout !== null) {
        clearTimeout(scheduledTimeout)
        scheduledTimeout = null
      }
    }
    cancelScheduledClassifyRef.current = cancelScheduledClassify
    let lastCandidate = protocol.get().candidate
    let lastSettled = protocol.get().settled
    const subscription = protocol.subscribe(() => {
      const next = protocol.get()
      const candidateChanged = next.candidate !== lastCandidate
      const settledChanged = next.settled !== lastSettled
      if (!candidateChanged && !settledChanged) return
      lastCandidate = next.candidate
      lastSettled = next.settled
      if (!next.candidate) {
        cancelScheduledClassify()
        return
      }
      if (!candidateChanged && settledChanged) {
        cancelScheduledClassify()
        const token = microtaskToken
        queueMicrotask(() => {
          if (token !== microtaskToken) return
          classifyCandidateRef.current()
        })
        return
      }
      if (scheduledFrame !== null || scheduledTimeout !== null) return
      const run = () => {
        scheduledFrame = null
        scheduledTimeout = null
        classifyCandidateRef.current()
      }
      if (typeof requestAnimationFrame === "function") {
        scheduledFrame = requestAnimationFrame(run)
      } else {
        scheduledTimeout = setTimeout(run, 0)
      }
    })
    const reservationLease = registerInboxReadReservationSurface(
      queryClient,
      channelId,
      setCandidate,
      { isDeferralReadable: () => Boolean(scrollRootElRef.current && readPresentationReadable(scrollRootElRef.current)) },
    )
    const readLease = registerReadSurface(
      queryClient,
      currentUser.id,
      { kind: "timeline", channelId },
    )
    reservationLeaseRef.current = reservationLease
    readLeaseRef.current = readLease
    return () => {
      cancelScheduledClassify()
      if (cancelScheduledClassifyRef.current === cancelScheduledClassify) {
        cancelScheduledClassifyRef.current = null
      }
      subscription.unsubscribe()
      reservationLeaseRef.current = null
      readLeaseRef.current = null
      releaseInboxReadReservationSurface(reservationLease)
      releaseReadSurface(readLease)
    }
  }, [channelId, currentUser.id, protocol, queryClient, setCandidate])

  useEffect(() => {
    const lease = readLeaseRef.current
    if (!lease || snapshotStatus !== "ready") return
    confirmReadSurface(lease, confirmedSeq)
  }, [confirmedSeq, snapshotStatus])

  const classifyCandidate = useCallback(() => {
    const candidate = protocol.get().candidate
    if (!candidate || !channelId) return
    const reservationLease = reservationLeaseRef.current
    if (!reservationLease) return
    const scrollRootEl = resolveScrollRootEl(scrollRootSource)
    if (snapshotStatus === "pending" || feedStatus === "pending" || !scrollRootEl) return
    if (!readPresentationReadable(scrollRootEl)) return
    if (
      snapshotStatus === "error"
      || feedStatus === "error"
      || !tailAttached
      || document.visibilityState !== "visible"
    ) {
      takeInboxReadReservationNegative(reservationLease)
      return
    }
    const correlated = messages
      .filter((message) => message.createdAt === candidate.lastMessageAt)
      .sort((left, right) => (right.seq ?? 0) - (left.seq ?? 0))[0]
    if (!correlated) {
      const loadedTail = messages.reduce<string | undefined>((latest, message) => (
        message.createdAt && (!latest || message.createdAt > latest)
          ? message.createdAt
          : latest
      ), undefined)
      if (
        loadedTail
        && loadedTail < candidate.lastMessageAt
        && !protocol.get().started.has(candidate.fingerprint)
      ) {
        const original = source.capture()
        original()
        protocol.setState((state) => ({ ...state, started: new Set(state.started).add(candidate.fingerprint) }))
        void catchUp().catch(() => undefined).finally(() => {
          try { original() } catch { return }
          protocol.setState((state) => ({ ...state, settled: new Set(state.settled).add(candidate.fingerprint) }))
        })
        return
      }
      if (
        !loadedTail
        || loadedTail >= candidate.lastMessageAt
        || protocol.get().settled.has(candidate.fingerprint)
      ) {
        takeInboxReadReservationNegative(reservationLease)
      }
      return
    }
    const node = queryMessageBodyById(scrollRootEl, correlated.id)
    if (!node) takeInboxReadReservationNegative(reservationLease)
  }, [catchUp, channelId, feedStatus, messages, protocol, scrollRootSource, snapshotStatus, source, tailAttached])

  useLayoutEffect(() => {
    classifyCandidateRef.current = classifyCandidate
  }, [classifyCandidate])

  useEffect(() => {
    cancelScheduledClassifyRef.current?.()
    classifyCandidate()
  }, [classifyCandidate])

  useEffect(() => {
    if (!channelId) return
    if (typeof IntersectionObserver === "undefined") return
    const readLease = readLeaseRef.current
    const reservationLease = reservationLeaseRef.current
    if (!readLease || !reservationLease) return
    const attach = (scrollRootEl: HTMLElement) => {
    let observerGeneration = 0
    let presentationReadable = readPresentationReadable(scrollRootEl)
    let bindings = new WeakMap<Element, { id: string; generation: number }>()
    let boundElements = new Set<Element>()
    let observer: IntersectionObserver
    let observerActive = false
    const retireObserver = () => {
      if (!observerActive) return
      observerGeneration += 1
      observerActive = false
      boundElements.clear()
      observer.disconnect()
      observer.takeRecords()
    }
    const bind = (node: Element) => {
      if (!observerActive) return
      const id = (node as HTMLElement).dataset.msgId
      if (!id) return
      const previous = bindings.get(node)
      if (previous) {
        if (previous.id !== id) sample()
        return
      }
      bindings.set(node, { id, generation: observerGeneration })
      boundElements.add(node)
      observer.observe(node)
    }
    const unbind = (node: Element) => {
      if (!observerActive) return
      if (!bindings.has(node)) return
      bindings.delete(node)
      boundElements.delete(node)
      observer.unobserve(node)
    }
    const collectMsgNodes = (node: Node, out: Element[]) => {
      if ((node as { nodeType?: number }).nodeType !== 1) return
      const element = node as Element
      if (element.matches?.(MESSAGE_ID_SELECTOR)) out.push(element)
      element.querySelectorAll?.(MESSAGE_ID_SELECTOR).forEach((child) => out.push(child))
    }
    const createObserver = () => {
      const observerEpoch = observerGeneration
      const currentBindings = new WeakMap<Element, { id: string; generation: number }>()
      bindings = currentBindings
      boundElements = new Set<Element>()
      observerActive = true
      return new IntersectionObserver((entries) => {
        if (observerEpoch !== observerGeneration) return
        if (!readPresentationReadable(scrollRootEl)) return
        if (!protocol.get().ready) return
        if (document.visibilityState !== "visible") {
          takeInboxReadReservationNegative(reservationLease)
          return
        }
        for (const entry of entries) {
          const binding = currentBindings.get(entry.target)
          if (!binding || binding.generation !== observerEpoch) continue
          if (!scrollRootEl.contains(entry.target)) continue
          if ((entry.target as HTMLElement).dataset.msgId !== binding.id) continue
          const message = protocol.get().visibleIds.has(binding.id) ? getCommunityDbRegistry(queryClient)?.collections.messages.get(binding.id) : undefined
          const isOwnWorkAgentMessage = includeOwnWorkTurns && Boolean(
            hasWorkTurnEmbed(message?.embeds)
            || message?.botCreation
            || message?.serverSetup
            || message?.botTrigger,
          )
          const isOwnNonWorkTurn = message?.authorId === currentUser.id && !isOwnWorkAgentMessage
          if (!message?.seq || isOwnNonWorkTurn) continue
          const activeCandidate = protocol.get().candidate
          const correlated = activeCandidate?.lastMessageAt === message.createdAt
          if (!isIntersectionEntryReadVisible(entry)) {
            if (correlated) takeInboxReadReservationNegative(reservationLease)
            continue
          }
          const generation = submitReadIntentGeneration(readLease, {
            kind: "timeline",
            channelId,
            messageId: message.id,
            seq: message.seq,
          })
          if (generation !== null && correlated) {
            promoteInboxReadReservation(reservationLease, generation)
          }
        }
      }, {
        root: scrollRootEl,
        rootMargin: `0px 0px -${Number(scrollRootEl.dataset.composerOcclusion) || 0}px 0px`,
        threshold: READ_OBSERVER_THRESHOLDS,
      })
    }
    observer = createObserver()

    const sample = () => {
      if (!readPresentationReadable(scrollRootEl)) return
      retireObserver()
      if (document.visibilityState !== "visible") {
        takeInboxReadReservationNegative(reservationLease)
        return
      }
      observer = createObserver()
      scrollRootEl.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR).forEach(bind)
      resumeReadCoordinator(queryClient)
    }
    const checkBoundIdentityChanges = (pruneDetached: boolean): boolean => {
      if (!observerActive) return false
      for (const node of Array.from(boundElements)) {
        if (pruneDetached && !scrollRootEl.contains(node)) {
          unbind(node)
          continue
        }
        const nextId = (node as HTMLElement).dataset.msgId
        if (!nextId) {
          unbind(node)
          continue
        }
        const previous = bindings.get(node)
        if (previous && previous.id !== nextId) {
          sample()
          return true
        }
      }
      return false
    }
    const syncBindings = () => {
      if (!observerActive || isParentLayerPaused(scrollRootEl)) return
      if (checkBoundIdentityChanges(true)) return
      scrollRootEl.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR).forEach(bind)
    }
    syncBindingsRef.current = syncBindings
    if (!isParentLayerPaused(scrollRootEl)) {
      scrollRootEl.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR).forEach(bind)
    }

    const observedContainers = new WeakSet<Element>()
    let observedContentEl: HTMLElement | null = null
    let observedRowsEl: HTMLElement | null = null

    const mutations = typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver((records) => {
          const nextPresentationReadable = readPresentationReadable(scrollRootEl)
          const presentationRevealed = !presentationReadable && nextPresentationReadable
          const presentationChanged = presentationReadable !== nextPresentationReadable
            || records.some((record) => record.type === "attributes"
              && (record.attributeName === READ_POSITION_READY_ATTR && record.oldValue === "false"
                || record.attributeName === COMPOSER_OCCLUSION_ATTR))
          attachScopedContainers()
          if (presentationChanged) {
            retireObserver()
          }
          presentationReadable = nextPresentationReadable
          if (presentationRevealed || (presentationChanged && nextPresentationReadable)) {
            sample()
            if (document.visibilityState === "visible") classifyCandidateRef.current()
            return
          }
          const removedElements: Element[] = []
          const addedElements: Element[] = []
          for (const record of records) {
            if (record.removedNodes) {
              for (const node of record.removedNodes) collectMsgNodes(node, removedElements)
            }
            if (record.addedNodes) {
              for (const node of record.addedNodes) collectMsgNodes(node, addedElements)
            }
          }
          if (removedElements.length > 0 && addedElements.length > 0) {
            const removedSet = new Set(removedElements)
            if (addedElements.some((element) => removedSet.has(element))) {
              sample()
              return
            }
          }
          if (checkBoundIdentityChanges(false)) return
          if (removedElements.length === 0 && addedElements.length === 0) return
          for (const element of removedElements) unbind(element)
          if (isParentLayerPaused(scrollRootEl)) return
          for (const element of addedElements) bind(element)
          if (observerActive) {
            scrollRootEl.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR).forEach(bind)
          }
        })

    const attachScopedContainers = () => {
      if (!mutations) return
      const contentEl = scrollRootEl.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
      if (contentEl && contentEl !== observedContentEl && !observedContainers.has(contentEl)) {
        observedContentEl = contentEl
        observedContainers.add(contentEl)
        mutations.observe(contentEl, {
          attributes: true,
          attributeFilter: ["aria-hidden", "inert", READ_POSITION_READY_ATTR],
          attributeOldValue: true,
          childList: true,
          subtree: false,
        })
      }
      const rowsEl = scrollRootEl.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
      if (rowsEl && rowsEl !== observedRowsEl && !observedContainers.has(rowsEl)) {
        observedRowsEl = rowsEl
        observedContainers.add(rowsEl)
        mutations.observe(rowsEl, {
          childList: true,
          subtree: false,
        })
      }
    }

    mutations?.observe(scrollRootEl, {
      attributes: true,
      attributeFilter: ["aria-hidden", "inert", READ_POSITION_READY_ATTR, COMPOSER_OCCLUSION_ATTR],
      attributeOldValue: true,
      childList: true,
      subtree: false,
    })
    attachScopedContainers()
    const parentLayer = scrollRootEl.closest(THREAD_PARENT_SELECTOR)
    if (parentLayer) mutations?.observe(parentLayer, {
      attributes: true, attributeFilter: ["inert", "aria-hidden", READ_OBSERVATION_PAUSED_ATTR], attributeOldValue: true,
    })
    const hiddenAncestor = scrollRootEl.closest("[inert], [aria-hidden='true']")
    if (hiddenAncestor && hiddenAncestor !== scrollRootEl && hiddenAncestor !== parentLayer) {
      mutations?.observe(hiddenAncestor, {
        attributes: true, attributeFilter: ["inert", "aria-hidden"], attributeOldValue: true,
      })
    }
    document.addEventListener("visibilitychange", sample)
    window.addEventListener("pageshow", sample)
    return () => {
      syncBindingsRef.current = null
      retireObserver()
      mutations?.disconnect()
      document.removeEventListener("visibilitychange", sample)
      window.removeEventListener("pageshow", sample)
    }
    }
    if (!isScrollRootAtom(scrollRootSource)) {
      return scrollRootSource ? attach(scrollRootSource) : undefined
    }
    let attachedEl = scrollRootSource.get()
    let detach = attachedEl ? attach(attachedEl) : undefined
    let disposed = false
    let pendingSyncToken = 0
    const syncAttachedRoot = () => {
      if (disposed) return
      const next = scrollRootSource.get()
      scrollRootElRef.current = next
      if (next === attachedEl) return
      detach?.()
      attachedEl = next
      detach = next ? attach(next) : undefined
      if (next) {
        cancelScheduledClassifyRef.current?.()
        classifyCandidateRef.current()
        if (snapshotStatus === "ready" && document.visibilityState === "visible" && readPresentationReadable(next)) {
          resumeReadCoordinator(queryClient)
        }
      }
    }
    const sub = scrollRootSource.subscribe(() => {
      const token = ++pendingSyncToken
      queueMicrotask(() => {
        if (disposed || token !== pendingSyncToken) return
        syncAttachedRoot()
      })
    })
    return () => {
      disposed = true
      pendingSyncToken += 1
      sub.unsubscribe()
      detach?.()
    }
  }, [channelId, currentUser.id, feedStatus, includeOwnWorkTurns, protocol, queryClient, scrollRootSource, snapshotStatus])

  useEffect(() => {
    syncBindingsRef.current?.()
    const scrollRootEl = resolveScrollRootEl(scrollRootSource)
    if (
      !channelId
      || !scrollRootEl
      || snapshotStatus !== "ready"
      || document.visibilityState !== "visible"
      || !readPresentationReadable(scrollRootEl)
    ) return
    resumeReadCoordinator(queryClient)
  }, [channelId, messages, queryClient, scrollRootSource, snapshotStatus])
}
