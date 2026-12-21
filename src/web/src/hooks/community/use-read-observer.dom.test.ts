import { messageSeedFixture } from "@/test/community-resource-fixtures"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createElement, type PropsWithChildren } from "react"
import { act, renderHook, type RenderHookResult } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { ingestMessages } from "@/lib/community-db/sync"

let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
let queryClient: Awaited<ReturnType<typeof createCommunityQueryOwner>>["client"]
const unmounts: Array<() => void> = []
let activeView: RenderHookResult<void, Parameters<typeof useTimelineReadObserver>[0]> | undefined
const coordinator = vi.hoisted(() => ({
  register: vi.fn(() => ({ lease: "timeline" })),
  release: vi.fn(),
  confirm: vi.fn(),
  resume: vi.fn(),
  submit: vi.fn(() => 1),
}))
const reservation = vi.hoisted(() => ({
  register: vi.fn(() => ({ lease: "reservation" })),
  release: vi.fn(),
  promote: vi.fn(),
  negative: vi.fn(() => true),
}))
const hookState = vi.hoisted(() => ({
  candidate: null as null | {
    channelId: string
    lastMessageAt: string
    fingerprint: string
    openerUnread: boolean
  },
}))
const refState = { persistent: false, reset() { this.persistent = false } }

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer-1", name: "Viewer", avatar: "V" }),
}))

vi.mock("./read-coordinator", async () => ({
  ...await vi.importActual<typeof import("./read-coordinator")>("./read-coordinator"),
  registerReadSurface: (...args: unknown[]) => coordinator.register(...args),
  releaseReadSurface: (...args: unknown[]) => coordinator.release(...args),
  confirmReadSurface: (...args: unknown[]) => coordinator.confirm(...args),
  resumeReadCoordinator: (...args: unknown[]) => coordinator.resume(...args),
  submitReadIntentGeneration: (...args: unknown[]) => coordinator.submit(...args),
}))

vi.mock("./inbox-read-reservation", async () => ({
  ...await vi.importActual<typeof import("./inbox-read-reservation")>("./inbox-read-reservation"),
  registerInboxReadReservationSurface: (...args: unknown[]) => reservation.register(...args),
  releaseInboxReadReservationSurface: (...args: unknown[]) => reservation.release(...args),
  promoteInboxReadReservation: (...args: unknown[]) => reservation.promote(...args),
  takeInboxReadReservationNegative: (...args: unknown[]) => reservation.negative(...args),
}))

import { useTimelineReadObserver } from "./use-read-observer"

type ObserverRecord = {
  callback: IntersectionObserverCallback
  observed: Set<Element>
  queued: IntersectionObserverEntry[]
  actions: string[]
  disconnected: boolean
  options?: IntersectionObserverInit
}

let observers: ObserverRecord[]
let visibility: DocumentVisibilityState
let visibilityListeners: Set<() => void>
let pageShowListeners: Set<() => void>
let mutationCallback: MutationCallback | undefined
let mutationObserveCalls: Array<{ target: Node; options?: MutationObserverInit }> = []

class FakeIntersectionObserver {
  private readonly record: ObserverRecord

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.record = {
      callback,
      options,
      observed: new Set(),
      queued: [],
      actions: [],
      disconnected: false,
    }
    observers.push(this.record)
  }

  observe(element: Element) {
    this.record.actions.push(`observe:${(element as HTMLElement).dataset.msgId ?? "unknown"}`)
    this.record.observed.add(element)
  }

  unobserve(element: Element) {
    this.record.actions.push(`unobserve:${(element as HTMLElement).dataset.msgId ?? "unknown"}`)
    this.record.observed.delete(element)
  }

  takeRecords() {
    this.record.actions.push("takeRecords")
    return this.record.queued.splice(0)
  }

  disconnect() {
    this.record.actions.push("disconnect")
    this.record.disconnected = true
    this.record.observed.clear()
  }
}

function makeRow(id: string) {
  const row = document.createElement("div")
  row.dataset.msgId = id
  return row
}

type ContentBoundary = HTMLElement & {
  setAriaHidden: (hidden: boolean) => void
  setInert: (inert: boolean) => void
  setReadable: (readable: boolean) => void
}
function makeContentBoundary(initiallyReadable = true): ContentBoundary {
  const boundary = document.createElement("div")
  boundary.setAttribute("data-message-list-content", "")
  const setAriaHidden = (hidden: boolean) => boundary.setAttribute("aria-hidden", String(hidden))
  const setInert = (inert: boolean) => boundary.toggleAttribute("inert", inert)
  const setReadable = (readable: boolean) => { setAriaHidden(!readable); setInert(!readable) }
  setReadable(initiallyReadable)
  return Object.assign(boundary, { setAriaHidden, setInert, setReadable })
}
function makeRoot(rows: HTMLElement[], boundary: ContentBoundary | null = makeContentBoundary()) {
  const root = document.createElement("div")
  if (boundary) { boundary.append(...rows); root.append(boundary) }
  else root.append(...rows)
  return root
}
function takeUnmounts() { return unmounts.splice(0) }

function trigger(record: ObserverRecord, target: Element, ratio = 1) {
  const entry = {
    target,
    time: performance.now(),
    isIntersecting: true,
    intersectionRatio: ratio,
  } as IntersectionObserverEntry
  act(() => record.callback([entry], {} as IntersectionObserver))
}

function queueEntry(record: ObserverRecord, target: Element, ratio = 1) {
  record.queued.push({
    target,
    time: performance.now(),
    isIntersecting: true,
    intersectionRatio: ratio,
  } as IntersectionObserverEntry)
}

function deliverQueued(record: ObserverRecord) {
  act(() => record.callback(record.queued.splice(0), {} as IntersectionObserver))
}

function presentationAttributeRecord(
  boundary: ContentBoundary,
  attributeName: "aria-hidden" | "inert" | "data-read-position-ready",
) {
  return {
    type: "attributes",
    target: boundary,
    attributeName,
    addedNodes: [] as unknown as NodeList,
  } as MutationRecord
}

function setPresentationAttributeReadable(
  boundary: ContentBoundary,
  attributeName: "aria-hidden" | "inert" | "data-read-position-ready",
) {
  if (attributeName === "aria-hidden") boundary.setAriaHidden(false)
  else boundary.setInert(false)
}

function useTestRender(options: Partial<Parameters<typeof useTimelineReadObserver>[0]> = {}) {
  const row = makeRow("message-4"), root = makeRoot([row])
  const props: Parameters<typeof useTimelineReadObserver>[0] = {
    channelId: "channel-1",
    messages: [{ id: "message-4", seq: 4, authorId: "other-1", createdAt: "t4" }],
    scrollRootEl: root, snapshotStatus: "ready", feedStatus: "ready", tailAttached: true,
    confirmedSeq: 2, catchUp: () => Promise.resolve(), ...options,
  }
  act(() => ingestMessages(owner.registry, props.channelId ?? "channel-1", messageSeedFixture(props.channelId ?? "channel-1", props.messages.map((message) => ({ ...message, type: "chat" })))))
  if (refState.persistent && activeView) activeView.rerender(props)
  else {
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer-1", retainOwner: true }, children)
    activeView = renderHook(useTimelineReadObserver, { wrapper, initialProps: props })
    unmounts.push(activeView.unmount)
  }
  return { row, root }
}

describe("useTimelineReadObserver", () => {
  beforeEach(async () => {
    owner = await createCommunityQueryOwner("viewer-1")
    queryClient = owner.client
    activeView = undefined
    unmounts.length = 0
    observers = []
    visibility = "visible"
    visibilityListeners = new Set()
    pageShowListeners = new Set()
    mutationCallback = undefined
    mutationObserveCalls = []
    hookState.candidate = null
    refState.reset()
    vi.clearAllMocks()
    reservation.register.mockImplementation((_client, _channelId, setCandidate) => {
      if (hookState.candidate) setCandidate(hookState.candidate)
      return { lease: "reservation" }
    })
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
    vi.stubGlobal("MutationObserver", class {
      constructor(callback: MutationCallback) {
        mutationCallback = callback
      }

      observe(target: Node, options?: MutationObserverInit) {
        mutationObserveCalls.push({ target, options })
      }
      disconnect() {}
    })
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility)
    const addDocument = document.addEventListener.bind(document), removeDocument = document.removeEventListener.bind(document)
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "visibilitychange") visibilityListeners.add(listener as () => void)
      addDocument(type, listener, options)
    })
    vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
      visibilityListeners.delete(listener as () => void); removeDocument(type, listener, options)
    })
    const addWindow = window.addEventListener.bind(window), removeWindow = window.removeEventListener.bind(window)
    vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "pageshow") pageShowListeners.add(listener as () => void)
      addWindow(type, listener, options)
    })
    vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, options) => {
      pageShowListeners.delete(listener as () => void); removeWindow(type, listener, options)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(["reveal", "cleanup"])("does not bind added rows to a retired hidden observer before %s", (end) => {
    const { row, root } = useTestRender()
    const boundary = root.querySelector<ContentBoundary>("[data-message-list-content]")!
    const retired = observers[0]!
    boundary.setReadable(false)
    mutationCallback?.([presentationAttributeRecord(boundary, "aria-hidden")], {} as MutationObserver)
    const added = makeRow("message-5")
    boundary.append(added)
    mutationCallback?.([{
      type: "childList", target: boundary, addedNodes: [added] as unknown as NodeList,
      removedNodes: [] as unknown as NodeList,
    } as MutationRecord], {} as MutationObserver)
    expect(retired.disconnected).toBe(true)
    expect(retired.observed.size).toBe(0)
    trigger(retired, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    if (end === "reveal") {
      boundary.setReadable(true)
      mutationCallback?.([presentationAttributeRecord(boundary, "aria-hidden")], {} as MutationObserver)
      const current = observers.at(-1)!
      expect(current).not.toBe(retired)
      expect(current.observed.has(added)).toBe(true)
      trigger(current, row)
      expect(coordinator.submit).toHaveBeenCalledOnce()
    }
    takeUnmounts().forEach((unmount) => unmount())
    expect(observers.every((observer) => observer.disconnected && observer.observed.size === 0)).toBe(true)
  })

  it("accepts a current first intersection whose frame time precedes registration", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(145)
    try {
      const { row } = useTestRender()
      act(() => observers[0]!.callback([{
        target: row, time: 144, isIntersecting: true, intersectionRatio: 1,
      } as IntersectionObserverEntry], {} as IntersectionObserver))
      expect(coordinator.submit).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" }, {
        kind: "timeline", channelId: "channel-1", messageId: "message-4", seq: 4,
      })
    } finally { clock.mockRestore() }
  })

  it.each(["channel", "dm"] as const)("keeps the %s scope on the actual timeline observer intent and lifetime", (kind) => {
    const channelId = `${kind}-1`
    const row = makeRow("message-4")
    const props: Parameters<typeof useTimelineReadObserver>[0] = {
      channelId,
      messages: [{ id: "message-4", type: "chat", seq: 4, authorId: "other-1", createdAt: "t4" }],
      scrollRootEl: makeRoot([row]),
      snapshotStatus: "ready",
      feedStatus: "ready",
      tailAttached: true,
      confirmedSeq: 2,
      catchUp: () => Promise.resolve(),
    }
    act(() => ingestMessages(owner.registry, channelId, messageSeedFixture(channelId, props.messages)))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer-1", retainOwner: true }, children)
    const view = renderHook(useTimelineReadObserver, { wrapper, initialProps: props })

    expect(coordinator.register).toHaveBeenCalledExactlyOnceWith(queryClient, "viewer-1", { kind: "timeline", channelId })
    expect(coordinator.confirm).toHaveBeenCalledWith({ lease: "timeline" }, 2)
    expect(observers).toHaveLength(1)
    trigger(observers[0]!, row)
    expect(coordinator.submit).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" }, {
      kind: "timeline", channelId, messageId: "message-4", seq: 4,
    })
    view.unmount()
    expect(coordinator.release).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" })
    expect(observers[0]!.disconnected).toBe(true)
  })

  it("accepts only after the snapshot-ready observer sees a visible foreign row", () => {
    useTestRender({ snapshotStatus: "pending" })
    takeUnmounts()
    expect(coordinator.register).toHaveBeenCalled()
    trigger(observers[0]!, makeRow("message-4"))
    expect(coordinator.submit).not.toHaveBeenCalled()

    unmounts.length = 0
    vi.clearAllMocks()
    const { row } = useTestRender({ snapshotStatus: "ready" })
    takeUnmounts()
    expect(coordinator.register).toHaveBeenCalledWith(
      queryClient,
      "viewer-1",
      { kind: "timeline", channelId: "channel-1" },
    )
    expect(coordinator.confirm).toHaveBeenCalledWith({ lease: "timeline" }, 2)
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledWith({ lease: "timeline" }, {
      kind: "timeline",
      channelId: "channel-1",
      messageId: "message-4",
      seq: 4,
    })
  })

  it("does not clear projection or promote an Inbox lease when the coordinator rejects intent", () => {
    coordinator.submit.mockReturnValueOnce(null)
    const { row } = useTestRender()
    takeUnmounts()

    trigger(observers[0]!, row)

    expect(reservation.promote).not.toHaveBeenCalled()
  })

  it("keeps observing visible rows when MutationObserver is unavailable", () => {
    vi.stubGlobal("MutationObserver", undefined)
    const { row } = useTestRender()
    const cleanups = takeUnmounts()

    expect(observers).toHaveLength(1)
    trigger(observers[0]!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()

    for (const unmount of cleanups) unmount()
    expect(observers[0]!.disconnected).toBe(true)
  })

  it("keeps a no-boundary forum surface readable for intent, negative classification, and resume", () => {
    hookState.candidate = {
      channelId: "forum-1",
      lastMessageAt: "t3",
      fingerprint: "forum-t3",
      openerUnread: true,
    }
    const rows = [makeRow("opener-a"), makeRow("opener-b"), makeRow("opener-c")]
    const root = makeRoot(rows, null)
    useTestRender({
      channelId: "forum-1",
      messages: [
        { id: "opener-a", seq: 1, authorId: "alice" },
        { id: "opener-b", seq: 2, authorId: "alice" },
        { id: "opener-c", seq: 3, authorId: "alice" },
      ],
      scrollRootEl: root,
      tailAttached: false,
      confirmedSeq: 0,
    })
    takeUnmounts()

    expect(root.querySelector("[data-message-list-content]")).toBeNull()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
    expect(coordinator.resume).toHaveBeenCalledWith(queryClient)
    trigger(observers[0]!, rows[0]!)

    expect(coordinator.submit).toHaveBeenCalledOnce()
    expect(coordinator.submit).toHaveBeenCalledWith({ lease: "timeline" }, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-a",
      seq: 1,
    })
  })

  it("rejects hidden callbacks and re-samples the static row on foreground", () => {
    const { row } = useTestRender()
    takeUnmounts()
    visibility = "hidden"
    trigger(observers[0]!, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
    for (const listener of visibilityListeners) listener()

    visibility = "visible"
    for (const listener of visibilityListeners) listener()
    expect(coordinator.resume).toHaveBeenCalledWith(queryClient)
    trigger(observers[0]!, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it.each(["inert", "data-read-observation-paused"])("keeps a mounted parent silent under %s until observation resumes", (attribute) => {
    const row = makeRow("message-4")
    const root = makeRoot([row])
    const parent = document.createElement("section")
    parent.setAttribute("data-thread-parent", "")
    parent.setAttribute(attribute, "")
    parent.append(root)
    useTestRender({ scrollRootEl: root })
    takeUnmounts()
    const parentObserve = mutationObserveCalls.find((call) => call.target === parent)
    expect(parentObserve?.options?.attributeFilter).toContain(attribute)
    trigger(observers[0]!, row)
    for (const listener of pageShowListeners) listener()
    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(coordinator.resume).not.toHaveBeenCalled()
    parent.removeAttribute(attribute)
    act(() => mutationCallback!([{
      type: "attributes", target: parent, attributeName: attribute, oldValue: "",
      addedNodes: [], removedNodes: [],
    } as unknown as MutationRecord], {} as MutationObserver))
    trigger(observers[0]!, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it("keeps all read side effects silent while presentation is hidden and inert", () => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-t4",
      openerUnread: false,
    }
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(false)
    useTestRender({
      scrollRootEl: makeRoot([row], boundary),
      tailAttached: false,
    })
    takeUnmounts()

    trigger(observers[0]!, row)
    for (const listener of visibilityListeners) listener()
    for (const listener of pageShowListeners) listener()

    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(reservation.promote).not.toHaveBeenCalled()
    expect(reservation.negative).not.toHaveBeenCalled()
    expect(coordinator.resume).not.toHaveBeenCalled()
  })

  it("keeps revealed semantic-pending content silent, drains old records, and opens on fresh geometry", () => {
    hookState.candidate = { channelId: "channel-1", lastMessageAt: "t4", fingerprint: "semantic-t4", openerUnread: false }
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(true)
    boundary.setAttribute("data-read-position-ready", "false")
    useTestRender({ scrollRootEl: makeRoot([row], boundary) })
    takeUnmounts()
    const record = observers[0]!
    trigger(record, row)
    queueEntry(record, row)
    const stale = record.queued[0]!
    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(reservation.promote).not.toHaveBeenCalled()
    boundary.setAttribute("data-read-position-ready", "true")
    act(() => mutationCallback!([presentationAttributeRecord(boundary, "data-read-position-ready")], {} as MutationObserver))
    expect(record.queued).toHaveLength(0)
    act(() => record.callback([stale], {} as IntersectionObserver))
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
    expect(reservation.promote).toHaveBeenCalledOnce()
  })

  it.each([
    { snapshotStatus: "error" as const },
    { feedStatus: "error" as const },
    { tailAttached: false },
  ])("negatively classifies an unusable ready surface: $snapshotStatus$feedStatus$tailAttached", (options) => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-t4",
      openerUnread: false,
    }
    useTestRender(options)
    takeUnmounts()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
  })

  it("negatively classifies a hidden ready surface before correlating messages", () => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-t4",
      openerUnread: false,
    }
    visibility = "hidden"
    useTestRender()
    takeUnmounts()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
  })

  it("correlates duplicate timestamps to the highest sequence and requires its DOM node", () => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-t4",
      openerUnread: false,
    }
    const high = makeRow("message-high")
    useTestRender({
      messages: [
        { id: "message-low", seq: 2, authorId: "other-1", createdAt: "t4" },
        { id: "message-high", seq: 5, authorId: "other-1", createdAt: "t4" },
      ],
      scrollRootEl: makeRoot([high]),
    })
    takeUnmounts()
    expect(reservation.negative).not.toHaveBeenCalled()

    unmounts.length = 0
    vi.clearAllMocks()
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-t4",
      openerUnread: false,
    }
    useTestRender({ scrollRootEl: makeRoot([]) })
    takeUnmounts()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
  })

  it("starts one catch-up for an unordered behind tail, then settles that fingerprint", async () => {
    refState.persistent = true
    const candidate = {
      channelId: "channel-1",
      lastMessageAt: "t9",
      fingerprint: "focused-t9",
      openerUnread: false,
    }
    hookState.candidate = candidate
    const catchUp = vi.fn().mockResolvedValue(undefined)
    const messages = [
      { id: "message-8", seq: 8, authorId: "other-1", createdAt: "t8" },
      { id: "message-7", seq: 7, authorId: "other-1", createdAt: "t7" },
    ] as any[]
    useTestRender({ catchUp, messages })
    takeUnmounts()
    expect(catchUp).toHaveBeenCalledOnce()
    expect(reservation.negative).not.toHaveBeenCalled()
    await act(async () => { await catchUp.mock.results[0]!.value })
    expect(reservation.negative).toHaveBeenCalledOnce()
    reservation.negative.mockClear()

    unmounts.length = 0
    hookState.candidate = candidate
    useTestRender({ catchUp, messages })
    takeUnmounts()
    expect(catchUp).toHaveBeenCalledOnce()
    expect(reservation.negative).toHaveBeenCalledOnce()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
  })

  it.each([
    { messages: [] as any[] },
    { messages: [{ id: "message-10", seq: 10, authorId: "other-1", createdAt: "u10" }] as any[] },
  ])("negatively classifies a missing candidate after the loaded tail is authoritative", ({ messages }) => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t9",
      fingerprint: "focused-t9",
      openerUnread: false,
    }
    useTestRender({ messages })
    takeUnmounts()
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
  })

  it("negatively classifies the correlated row below the visibility threshold", () => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-t4",
      openerUnread: false,
    }
    const { row } = useTestRender()
    takeUnmounts()
    trigger(observers[0]!, row, 0.1)
    expect(reservation.negative).toHaveBeenCalledWith({ lease: "reservation" })
    expect(coordinator.submit).not.toHaveBeenCalled()
  })

  it("fences a recycled node and a callback from a released route scope", () => {
    const { row } = useTestRender()
    const cleanups = takeUnmounts()
    const record = observers[0]!

    row.dataset.msgId = "message-recycled"
    trigger(record, row)
    expect(coordinator.submit).not.toHaveBeenCalled()

    row.dataset.msgId = "message-4"
    for (const unmount of cleanups) unmount()
    trigger(record, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(coordinator.release).toHaveBeenCalledWith({ lease: "timeline" })
    expect(reservation.release.mock.invocationCallOrder[0]).toBeLessThan(
      coordinator.release.mock.invocationCallOrder[0]!,
    )
  })

  it("refuses old callbacks after the same DOM node changes message identity and changes back", () => {
    const { row } = useTestRender({ messages: [{ id: "message-4", seq: 4, authorId: "other-1" }, { id: "message-5", seq: 5, authorId: "other-1" }] })
    const original = observers[0]!
    for (const id of ["message-5", "message-4"]) {
      row.dataset.msgId = id
      act(() => mutationCallback!([{ type: "attributes", target: row, attributeName: "data-msg-id", addedNodes: [] } as unknown as MutationRecord], {} as MutationObserver))
      trigger(original, row)
      expect(coordinator.submit).not.toHaveBeenCalled()
    }
    expect(observers).toHaveLength(3)
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" }, { kind: "timeline", channelId: "channel-1", messageId: "message-4", seq: 4 })
  })

  it("retires an old intersection when a row is removed and inserted again with the same id", () => {
    const { row, root } = useTestRender()
    const original = observers[0]!
    row.remove()
    root.append(row)
    act(() => mutationCallback!([{ type: "childList", target: root, removedNodes: [row], addedNodes: [row] } as unknown as MutationRecord], {} as MutationObserver))
    trigger(original, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it("binds direct and nested message rows added after the observer mounts", () => {
    useTestRender()
    takeUnmounts()
    const direct = makeRow("message-4")
    const nested = makeRow("message-4")
    const wrapper = document.createElement("div")
    wrapper.append(nested)

    mutationCallback?.([
      { addedNodes: [direct as unknown as Node] } as unknown as MutationRecord,
      { addedNodes: [{ nodeType: 3 } as Node, wrapper as unknown as Node] } as unknown as MutationRecord,
    ], {} as MutationObserver)

    expect(observers[0]!.observed.has(direct)).toBe(true)
    expect(observers[0]!.observed.has(nested)).toBe(true)
  })

  it("excludes the composer from read visibility and retires stale intersections when it grows", () => {
    const { row, root } = useTestRender()
    const original = observers.at(-1)!
    root.dataset.composerOcclusion = "132"
    act(() => mutationCallback!([{
      type: "attributes", target: root, attributeName: "data-composer-occlusion",
    } as MutationRecord], {} as MutationObserver))
    const current = observers.at(-1)!
    expect(current.options?.rootMargin).toBe("0px 0px -132px 0px")
    expect(original.disconnected).toBe(true)
    trigger(original, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(current, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it("retires queued reads when hiding and composer collapse arrive in the same mutation batch", () => {
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(true)
    const root = makeRoot([row], boundary)
    useTestRender({ scrollRootEl: root })
    const original = observers.at(-1)!
    queueEntry(original, row)
    boundary.setReadable(false)
    root.dataset.composerOcclusion = "0"
    act(() => mutationCallback!([
      presentationAttributeRecord(boundary, "aria-hidden"),
      presentationAttributeRecord(boundary, "inert"),
      { type: "attributes", target: root, attributeName: "data-composer-occlusion", addedNodes: [] as unknown as NodeList } as MutationRecord,
    ], {} as MutationObserver))
    boundary.setReadable(true)
    act(() => mutationCallback!([
      presentationAttributeRecord(boundary, "aria-hidden"),
      presentationAttributeRecord(boundary, "inert"),
    ], {} as MutationObserver))
    deliverQueued(original)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it("drains a hidden queued entry before rebinding the same node for reveal", () => {
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(false)
    const root = makeRoot([row], boundary)
    useTestRender({ scrollRootEl: root })
    takeUnmounts()
    const record = observers[0]!
    expect(mutationObserveCalls).toContainEqual({
      target: root,
      options: {
        attributes: true,
        attributeFilter: ["aria-hidden", "inert", "data-read-position-ready", "data-composer-occlusion"],
        attributeOldValue: true,
        childList: true,
        subtree: false,
      },
    })
    expect(mutationObserveCalls).toContainEqual({
      target: boundary,
      options: {
        attributes: true,
        attributeFilter: ["aria-hidden", "inert", "data-read-position-ready"],
        attributeOldValue: true,
        childList: true,
        subtree: false,
      },
    })
    expect(mutationObserveCalls.every((call) => call.options?.subtree !== true)).toBe(true)
    queueEntry(record, row)
    record.actions.length = 0

    boundary.setReadable(true)
    mutationCallback?.([{
      type: "attributes",
      target: boundary,
      attributeName: "aria-hidden",
      addedNodes: [] as unknown as NodeList,
    } as MutationRecord], {} as MutationObserver)

    const drainIndex = record.actions.indexOf("takeRecords")
    expect(drainIndex).toBeGreaterThan(record.actions.indexOf("disconnect"))
    expect(record.disconnected).toBe(true)
    expect(observers.at(-1)!.observed.has(row)).toBe(true)

    deliverQueued(record)
    expect(coordinator.submit).not.toHaveBeenCalled()

    const current = observers.at(-1)!
    queueEntry(current, row)
    deliverQueued(current)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it.each([
    {
      label: "aria-hidden then inert across two deliveries",
      first: "aria-hidden" as const,
      second: "inert" as const,
    },
    {
      label: "inert then aria-hidden across two deliveries",
      first: "inert" as const,
      second: "aria-hidden" as const,
    },
  ])("resamples once for $label", ({ first, second }) => {
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(false)
    useTestRender({ scrollRootEl: makeRoot([row], boundary) })
    takeUnmounts()
    const record = observers[0]!
    record.actions.length = 0

    setPresentationAttributeReadable(boundary, first)
    mutationCallback?.([
      presentationAttributeRecord(boundary, first),
    ], {} as MutationObserver)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(0)
    expect(coordinator.resume).not.toHaveBeenCalled()

    setPresentationAttributeReadable(boundary, second)
    mutationCallback?.([
      presentationAttributeRecord(boundary, second),
    ], {} as MutationObserver)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(1)
    expect(coordinator.resume).toHaveBeenCalledOnce()

    mutationCallback?.([
      presentationAttributeRecord(boundary, second),
    ], {} as MutationObserver)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(1)
    expect(coordinator.resume).toHaveBeenCalledOnce()
  })

  it("resamples once when both presentation attributes become readable in one delivery", () => {
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(false)
    useTestRender({ scrollRootEl: makeRoot([row], boundary) })
    takeUnmounts()
    const record = observers[0]!
    record.actions.length = 0

    boundary.setAriaHidden(false)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(0)
    expect(coordinator.resume).not.toHaveBeenCalled()

    boundary.setInert(false)
    mutationCallback?.([
      presentationAttributeRecord(boundary, "aria-hidden"),
      presentationAttributeRecord(boundary, "inert"),
    ], {} as MutationObserver)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(1)
    expect(coordinator.resume).toHaveBeenCalledOnce()

    mutationCallback?.([
      presentationAttributeRecord(boundary, "aria-hidden"),
      presentationAttributeRecord(boundary, "inert"),
    ], {} as MutationObserver)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(1)
    expect(coordinator.resume).toHaveBeenCalledOnce()
  })

  it("drains reveal entries but preserves the document-hidden negative return", () => {
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(false)
    useTestRender({ scrollRootEl: makeRoot([row], boundary) })
    takeUnmounts()
    const record = observers[0]!
    queueEntry(record, row)
    record.actions.length = 0
    visibility = "hidden"

    boundary.setReadable(true)
    mutationCallback?.([{
      type: "attributes",
      target: boundary,
      attributeName: "aria-hidden",
      addedNodes: [] as unknown as NodeList,
    } as MutationRecord], {} as MutationObserver)

    expect(record.actions).toEqual(["disconnect", "takeRecords"])
    expect(record.queued).toHaveLength(0)
    expect(reservation.negative).toHaveBeenCalledOnce()
    expect(coordinator.resume).not.toHaveBeenCalled()

    visibility = "visible"
    for (const listener of visibilityListeners) listener()
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(1)
    expect(observers.at(-1)!.observed.has(row)).toBe(true)
    expect(coordinator.resume).toHaveBeenCalledOnce()
  })

  it("replaces visibility and pageshow observers while refusing their retired callbacks", () => {
    const { row } = useTestRender()
    takeUnmounts()
    const record = observers[0]!
    coordinator.resume.mockClear()
    record.actions.length = 0

    for (const listener of visibilityListeners) listener()
    for (const listener of pageShowListeners) listener()

    expect(coordinator.resume).toHaveBeenCalledTimes(2)
    expect(record.actions.filter((action) => action === "takeRecords")).toHaveLength(1)
    expect(observers).toHaveLength(3)
    expect(record.disconnected).toBe(true)
    expect(observers[1]!.disconnected).toBe(true)
    expect(observers[2]!.observed.has(row)).toBe(true)
    trigger(record, row)
    trigger(observers[1]!, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers[2]!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it.each(["inert", "aria-hidden"] as const)("blocks read submission under an ancestor %s outside data-thread-parent and resamples on reveal", (attribute) => {
    const row = makeRow("message-4")
    const root = makeRoot([row])
    const ancestor = document.createElement("div")
    if (attribute === "inert") ancestor.setAttribute("inert", "")
    else ancestor.setAttribute("aria-hidden", "true")
    ancestor.append(root)
    useTestRender({ scrollRootEl: root })
    takeUnmounts()

    expect(mutationObserveCalls.some((call) => call.target === ancestor && call.options?.attributeFilter?.includes(attribute))).toBe(true)
    expect(mutationObserveCalls.every((call) => call.options?.subtree !== true)).toBe(true)

    trigger(observers[0]!, row)
    for (const listener of pageShowListeners) listener()
    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(coordinator.resume).not.toHaveBeenCalled()

    ancestor.removeAttribute(attribute)
    act(() => mutationCallback!([{
      type: "attributes", target: ancestor, attributeName: attribute, oldValue: attribute === "inert" ? "" : "true",
      addedNodes: [], removedNodes: [],
    } as unknown as MutationRecord], {} as MutationObserver))

    trigger(observers[0]!, row)
    expect(coordinator.submit).not.toHaveBeenCalled()
    trigger(observers.at(-1)!, row)
    expect(coordinator.submit).toHaveBeenCalledOnce()
  })

  it("marks tall messages read and promotes Inbox reservation when visible height reaches 20% of viewport", () => {
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "focused-tall-t4",
      openerUnread: false,
    }
    const { row } = useTestRender()
    takeUnmounts()
    const observer = observers[0]!
    expect(observer.options?.threshold).toEqual([0, 0.01, 0.02, 0.05, 0.1, 0.2])

    // Only 40px of a 3000px message visible in a 400px viewport (< 80px threshold) -> negative classification.
    act(() => observer.callback([{
      target: row,
      time: performance.now(),
      isIntersecting: true,
      intersectionRatio: 40 / 3000,
      boundingClientRect: DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 3000 }),
      intersectionRect: DOMRect.fromRect({ x: 0, y: 360, width: 300, height: 40 }),
      rootBounds: DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 400 }),
    } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(coordinator.submit).not.toHaveBeenCalled()
    expect(reservation.negative).toHaveBeenCalledOnce()

    // 100px visible in a 400px viewport (>= 80px = 20% of viewport height) -> submits read and promotes.
    act(() => observer.callback([{
      target: row,
      time: performance.now(),
      isIntersecting: true,
      intersectionRatio: 100 / 3000,
      boundingClientRect: DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 3000 }),
      intersectionRect: DOMRect.fromRect({ x: 0, y: 300, width: 300, height: 100 }),
      rootBounds: DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 400 }),
    } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(coordinator.submit).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" }, {
      kind: "timeline",
      channelId: "channel-1",
      messageId: "message-4",
      seq: 4,
    })
    expect(reservation.promote).toHaveBeenCalledOnce()

    // Null rootBounds with zero clientHeight stays safely non-visible.
    coordinator.submit.mockClear()
    act(() => observer.callback([{
      target: row,
      time: performance.now(),
      isIntersecting: true,
      intersectionRatio: 0.04,
      boundingClientRect: DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 3000 }),
      intersectionRect: DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 100 }),
      rootBounds: null,
    } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(coordinator.submit).not.toHaveBeenCalled()
  })

  it("observes a reused row when data-msg-id hydrates in place on messages updates without subtree observation", () => {
    refState.persistent = true
    const row = document.createElement("div")
    const root = makeRoot([row])
    useTestRender({ scrollRootEl: root, messages: [] })
    expect(observers[0]!.observed.has(row)).toBe(false)
    expect(mutationObserveCalls.every((call) => call.options?.subtree !== true)).toBe(true)

    row.dataset.msgId = "message-6"
    useTestRender({
      scrollRootEl: root,
      messages: [{ id: "message-6", seq: 6, authorId: "other-1", createdAt: "t6" }],
    })

    expect(observers[0]!.observed.has(row)).toBe(true)
    expect(mutationObserveCalls.every((call) => call.options?.subtree !== true)).toBe(true)
    trigger(observers[0]!, row)
    expect(coordinator.submit).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" }, {
      kind: "timeline",
      channelId: "channel-1",
      messageId: "message-6",
      seq: 6,
    })
  })

  it("resamples and retires stale callbacks when data-msg-id changes in place on messages updates", () => {
    refState.persistent = true
    const row = makeRow("msg:client:1")
    const root = makeRoot([row])
    useTestRender({
      scrollRootEl: root,
      messages: [{ id: "msg:client:1", authorId: "other-1", createdAt: "t7" }],
    })
    const original = observers[0]!
    expect(original.observed.has(row)).toBe(true)

    row.dataset.msgId = "message-7"
    useTestRender({
      scrollRootEl: root,
      messages: [{ id: "message-7", seq: 7, authorId: "other-1", createdAt: "t7" }],
    })

    expect(original.disconnected).toBe(true)
    expect(observers).toHaveLength(2)
    expect(mutationObserveCalls.every((call) => call.options?.subtree !== true)).toBe(true)

    trigger(original, row)
    expect(coordinator.submit).not.toHaveBeenCalled()

    trigger(observers[1]!, row)
    expect(coordinator.submit).toHaveBeenCalledExactlyOnceWith({ lease: "timeline" }, {
      kind: "timeline",
      channelId: "channel-1",
      messageId: "message-7",
      seq: 7,
    })
  })

  it("reports live presentation readability via isDeferralReadable without releasing the reservation", () => {
    refState.persistent = true
    hookState.candidate = {
      channelId: "channel-1",
      lastMessageAt: "t4",
      fingerprint: "readable-t4",
      openerUnread: false,
    }
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(false)
    const root = makeRoot([row], boundary)
    const parent = document.createElement("section")
    parent.setAttribute("data-thread-parent", "")
    parent.append(root)
    useTestRender({ scrollRootEl: null, tailAttached: false })
    const options = reservation.register.mock.calls[0]?.[3] as { isDeferralReadable?: () => boolean } | undefined
    expect(typeof options?.isDeferralReadable).toBe("function")
    expect(options!.isDeferralReadable!()).toBe(false)
    expect(reservation.negative).not.toHaveBeenCalled()

    useTestRender({ scrollRootEl: root, tailAttached: false })
    expect(reservation.register).toHaveBeenCalledOnce()
    expect(options!.isDeferralReadable!()).toBe(false)
    expect(reservation.negative).not.toHaveBeenCalled()

    boundary.setAriaHidden(false)
    boundary.setInert(false)
    boundary.setAttribute("data-read-position-ready", "false")
    expect(options!.isDeferralReadable!()).toBe(false)
    expect(reservation.negative).not.toHaveBeenCalled()

    boundary.setAttribute("data-read-position-ready", "true")
    parent.setAttribute("data-read-observation-paused", "")
    expect(options!.isDeferralReadable!()).toBe(false)
    expect(reservation.negative).not.toHaveBeenCalled()

    parent.removeAttribute("data-read-observation-paused")
    expect(options!.isDeferralReadable!()).toBe(true)
  })

  it("arms and clears candidates with zero host re-renders and defers bottom-pinned classification past commit without spurious catchUp or false negative", () => {
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    let nextFrameId = 1
    const pendingFrames = new Map<number, FrameRequestCallback>()
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextFrameId++
      pendingFrames.set(id, cb)
      rafQueue.push(cb)
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      pendingFrames.delete(id)
    }) as typeof cancelAnimationFrame

    try {
      const row4 = makeRow("message-4")
      const boundary = makeContentBoundary(true)
      const root = makeRoot([row4], boundary)
      const catchUp = vi.fn(async () => {})
      let hostRenders = 0
      const initialMessages = [{ id: "message-4", seq: 4, authorId: "other-1", createdAt: "t4" }]
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer-1", retainOwner: true }, children)

      const view = renderHook(
        ({ messages, tailAttached }: { messages: typeof initialMessages; tailAttached: boolean }) => {
          hostRenders += 1
          useTimelineReadObserver({
            channelId: "channel-1",
            messages,
            scrollRootEl: root,
            snapshotStatus: "ready",
            feedStatus: "ready",
            tailAttached,
            confirmedSeq: 4,
            catchUp,
          })
        },
        { initialProps: { messages: initialMessages, tailAttached: true }, wrapper },
      )
      const setCandidate = reservation.register.mock.calls.at(-1)?.[2] as ((candidate: typeof hookState.candidate) => void) | undefined
      expect(typeof setCandidate).toBe("function")
      const rendersAfterMount = hostRenders

      // Arm candidate synchronously (as in WS onmessage before React commits message-5).
      act(() => {
        setCandidate!({
          channelId: "channel-1",
          lastMessageAt: "t5",
          fingerprint: "bottom-t5",
          openerUnread: false,
        })
      })
      // Zero host re-renders and zero premature catchUp / negative calls before commit.
      expect(hostRenders).toBe(rendersAfterMount)
      expect(catchUp).not.toHaveBeenCalled()
      expect(reservation.negative).not.toHaveBeenCalled()
      expect(pendingFrames.size).toBe(1)

      // Commit the appended message and DOM node: post-commit effect cancels pending rAF and sees mounted DOM.
      const row5 = makeRow("message-5")
      boundary.append(row5)
      view.rerender({
        messages: [...initialMessages, { id: "message-5", seq: 5, authorId: "other-1", createdAt: "t5" }],
        tailAttached: true,
      })
      expect(pendingFrames.size).toBe(0)
      expect(catchUp).not.toHaveBeenCalled()
      expect(reservation.negative).not.toHaveBeenCalled()

      // Clear candidate without host re-render.
      const rendersAfterCommit = hostRenders
      act(() => setCandidate!(null))
      expect(hostRenders).toBe(rendersAfterCommit)

      // Detached surface: arming candidate without host re-render triggers negative once rAF runs.
      view.rerender({
        messages: [...initialMessages, { id: "message-5", seq: 5, authorId: "other-1", createdAt: "t5" }],
        tailAttached: false,
      })
      const rendersWhenDetached = hostRenders
      act(() => {
        setCandidate!({
          channelId: "channel-1",
          lastMessageAt: "t6",
          fingerprint: "detached-t6",
          openerUnread: false,
        })
      })
      expect(hostRenders).toBe(rendersWhenDetached)
      expect(reservation.negative).not.toHaveBeenCalled()
      act(() => {
        for (const [id, cb] of Array.from(pendingFrames.entries())) {
          pendingFrames.delete(id)
          cb(performance.now())
        }
      })
      expect(hostRenders).toBe(rendersWhenDetached)
      expect(reservation.negative).toHaveBeenCalledOnce()
      view.unmount()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })

  it("attaches and detaches IntersectionObserver from a reactive scrollRootEl atom with zero host re-renders", async () => {
    const listeners = new Set<() => void>()
    let currentRoot: HTMLElement | null = null
    const scrollRootAtom = {
      get: () => currentRoot,
      set: (next: HTMLElement | null) => {
        currentRoot = next
        for (const l of listeners) l()
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return { unsubscribe: () => { listeners.delete(listener) } }
      },
    }
    const row = makeRow("message-4")
    const boundary = makeContentBoundary(true)
    const root = makeRoot([row], boundary)
    let hostRenders = 0
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer-1", retainOwner: true }, children)

    const view = renderHook(
      () => {
        hostRenders += 1
        useTimelineReadObserver({
          channelId: "channel-1",
          messages: [{ id: "message-4", seq: 4, authorId: "other-1", createdAt: "t4" }],
          scrollRootEl: scrollRootAtom,
          snapshotStatus: "ready",
          feedStatus: "ready",
          tailAttached: true,
          confirmedSeq: 0,
          catchUp: async () => {},
        })
      },
      { wrapper },
    )
    const rendersAfterMount = hostRenders
    expect(observers).toHaveLength(0)

    await act(async () => {
      scrollRootAtom.set(root)
      await Promise.resolve()
    })
    expect(hostRenders).toBe(rendersAfterMount)
    expect(observers).toHaveLength(1)
    expect(observers[0]!.observed.has(row)).toBe(true)
    expect(coordinator.resume).toHaveBeenCalled()

    await act(async () => {
      scrollRootAtom.set(null)
      await Promise.resolve()
    })
    expect(hostRenders).toBe(rendersAfterMount)
    expect(observers[0]!.disconnected).toBe(true)

    view.unmount()
  })

  it("defers scrollRootEl atom sync via cancellable microtask so child ref callbacks never evaluate stale messages, double-attach, or leak on unmount", async () => {
    let setCandidate: ((candidate: InboxReadCandidate | null) => void) | undefined
    reservation.register.mockImplementation((_client, _channelId, _scope, callbacks) => {
      setCandidate = callbacks.setCandidate
      return { dispose: vi.fn() }
    })

    const listeners = new Set<() => void>()
    let currentRoot: HTMLElement | null = null
    const scrollRootAtom = {
      get: () => currentRoot,
      set: (next: HTMLElement | null) => {
        currentRoot = next
        for (const l of listeners) l()
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return { unsubscribe: () => { listeners.delete(listener) } }
      },
    }

    const row4 = makeRow("message-4")
    const boundary = makeContentBoundary(true)
    const root1 = makeRoot([row4], boundary)
    const root2 = makeRoot([makeRow("message-5")], makeContentBoundary(true))

    function Child({ root }: { root: HTMLElement | null }) {
      // Simulates React child ref callback firing synchronously BEFORE parent useLayoutEffect updates messages/protocol
      return createElement("div", {
        ref: (el: HTMLDivElement | null) => {
          if (el && root) scrollRootAtom.set(root)
        },
      })
    }

    function Parent({
      messages,
      snapshotStatus,
      childRoot,
    }: {
      messages: Array<{ id: string; seq: number; authorId: string; createdAt: string }>
      snapshotStatus: "pending" | "ready" | "error"
      childRoot: HTMLElement | null
    }) {
      useTimelineReadObserver({
        channelId: "channel-1",
        messages,
        scrollRootEl: scrollRootAtom,
        snapshotStatus,
        feedStatus: "ready",
        tailAttached: true,
        confirmedSeq: 0,
        catchUp: async () => {},
      })
      return childRoot ? createElement(Child, { root: childRoot }) : null
    }

    const { render } = await import("@/test/react-dom-harness")
    const view = render(
      createElement(
        CommunityTestProvider,
        { client: owner.client, registry: owner.registry, userId: "viewer-1", retainOwner: true },
        createElement(Parent, { messages: [], snapshotStatus: "pending", childRoot: null }),
      ),
    )
    expect(observers).toHaveLength(0)

    // Arm read reservation candidate for message-4 BEFORE commit
    act(() => {
      setCandidate?.({
        channelId: "channel-1",
        lastMessageAt: "t4",
        fingerprint: "bottom-t4",
        openerUnread: false,
      })
    })

    // Same commit delivers message-4 + flips snapshotStatus -> ready + mounts Child whose ref synchronously sets scrollRootAtom(root1)
    await act(async () => {
      view.rerender(
        createElement(
          CommunityTestProvider,
          { client: owner.client, registry: owner.registry, userId: "viewer-1", retainOwner: true },
          createElement(Parent, {
            messages: [{ id: "message-4", seq: 4, authorId: "other-1", createdAt: "t4" }],
            snapshotStatus: "ready",
            childRoot: root1,
          }),
        ),
      )
      await Promise.resolve()
    })

    // Must NOT roll back reservation against stale empty messages and must attach exactly ONCE
    expect(reservation.negative).not.toHaveBeenCalled()
    expect(observers).toHaveLength(1)
    expect(observers[0]!.observed.has(row4)).toBe(true)

    // Rapid swap before microtask flushes cancels intermediate root and attaches only final root2
    const observersBeforeSwap = observers.length
    await act(async () => {
      scrollRootAtom.set(makeRoot([makeRow("intermediate")], makeContentBoundary(true)))
      scrollRootAtom.set(root2)
      await Promise.resolve()
    })
    expect(observers).toHaveLength(observersBeforeSwap + 1)

    // Unmount before queued microtask flushes must cancel cleanly without attaching
    const observersBeforeUnmount = observers.length
    const root3 = makeRoot([makeRow("after-unmount")], makeContentBoundary(true))
    await act(async () => {
      scrollRootAtom.set(root3)
      view.unmount()
      await Promise.resolve()
    })
    expect(observers).toHaveLength(observersBeforeUnmount)
  })
})
