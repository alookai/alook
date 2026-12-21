import { expect, vi } from "vitest"

type TrackedIntersectionObserver = {
  callback: IntersectionObserverCallback
  observed: Set<Element>
  disconnected: boolean
}

let intersectionObservers: TrackedIntersectionObserver[] = []

class TrackingIntersectionObserver {
  private readonly record: TrackedIntersectionObserver

  constructor(callback: IntersectionObserverCallback) {
    this.record = {
      callback,
      observed: new Set(),
      disconnected: false,
    }
    intersectionObservers.push(this.record)
  }

  observe(element: Element) {
    this.record.observed.add(element)
  }

  unobserve(element: Element) {
    this.record.observed.delete(element)
  }

  takeRecords() {
    return []
  }

  disconnect() {
    this.record.disconnected = true
    this.record.observed.clear()
  }
}

export function installTrackingIntersectionObserver() {
  intersectionObservers = []
  vi.stubGlobal("IntersectionObserver", TrackingIntersectionObserver)
}

export function getTrackedIntersectionObservers() {
  return intersectionObservers
}

export function activeObserversFor(element: Element) {
  return intersectionObservers.filter(
    (observer) => !observer.disconnected && observer.observed.has(element),
  )
}

export function intersect(element: Element, ratio = 1) {
  const active = activeObserversFor(element)
  expect(active.length).toBeGreaterThan(0)
  for (const observer of active) {
    observer.callback(
      [
        {
          target: element,
          isIntersecting: true,
          intersectionRatio: ratio,
          time: performance.now(),
        } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    )
  }
}
