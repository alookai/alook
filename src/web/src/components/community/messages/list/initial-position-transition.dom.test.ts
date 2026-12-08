import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { useInitialPositionTransition } from "./initial-position-transition"

type Input = Parameters<typeof useInitialPositionTransition>[0]
let latest: ReturnType<typeof useInitialPositionTransition>
function Probe(input: Input) {
  const presentation = useInitialPositionTransition(input)
  React.useLayoutEffect(() => { latest = presentation }, [presentation])
  return React.createElement("div", { "data-phase": presentation.phase })
}
const ready: Input = { firstWindowReady: true }

describe("initial message positioning presentation", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  it("reveals a qualified first window immediately without a positioning skeleton cover", () => {
    render(React.createElement(Probe, ready))
    expect(latest).toEqual({ phase: "revealed", showSkeleton: false, contentVisible: true, contentInteractive: true })
    expect(vi.getTimerCount()).toBe(0)
  })
  it("holds the skeleton until the first window is qualified and reveals immediately when ready", () => {
    const view = render(React.createElement(Probe, { firstWindowReady: false }))
    expect(latest).toEqual({ phase: "skeleton", showSkeleton: true, contentVisible: false, contentInteractive: false })
    view.rerender(React.createElement(Probe, ready))
    expect(latest).toMatchObject({ phase: "revealed", showSkeleton: false, contentVisible: true })
    expect(vi.getTimerCount()).toBe(0)
  })
  it("stays revealed without a timed phase across rerenders", () => {
    const view = render(React.createElement(Probe, ready))
    view.rerender(React.createElement(Probe, ready))
    expect(latest).toMatchObject({ phase: "revealed", contentVisible: true, contentInteractive: true })
    expect(vi.getTimerCount()).toBe(0)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
  it("returns to skeleton only if first-window qualification is lost", () => {
    const view = render(React.createElement(Probe, ready))
    view.rerender(React.createElement(Probe, { firstWindowReady: false }))
    expect(latest).toMatchObject({ phase: "skeleton", showSkeleton: true, contentVisible: false, contentInteractive: false })
  })
})
