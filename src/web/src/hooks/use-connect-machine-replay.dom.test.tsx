import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import FaqConnectMachineReplay from "@/components/home/faq-connect-machine-replay"

type MockTimeline = {
  play: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  restart: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  progress: ReturnType<typeof vi.fn>
}

let createMockTimeline: () => MockTimeline
let currentTimeline: MockTimeline | undefined
let onCompleteCb: (() => void) | null = null
let clearSpy = vi.fn()
let shouldFailLoad = false

vi.mock("@/components/home/landing-shell-motion", () => ({
  LandingShellMotion: ({ children }: { children?: React.ReactNode }) => <div data-testid="mock-shell">{children}</div>,
  PrototypeSheet: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/community/machines/pair-machine-sheet", () => ({
  PairMachineSteps: () => <button type="button" aria-label="Copy command">Copy</button>,
}))
vi.mock("@/components/community/machines/machine-card", () => ({
  MachineCard: () => <div>Studio Mac</div>,
}))
vi.mock("@/components/home/connect-machine-motion", () => ({
  createConnectMachineScene: (_el: HTMLElement, onComplete: () => void) => {
    if (shouldFailLoad) throw new Error("scene load failed")
    onCompleteCb = onComplete
    currentTimeline = createMockTimeline()
    return currentTimeline
  },
  clearConnectMachineInlineStyles: (...args: unknown[]) => clearSpy(...args),
}))

describe("useConnectMachineReplay lifecycle", () => {
  let ioCallback: ((entries: Partial<IntersectionObserverEntry>[]) => void) | null = null
  let reducedMotionMatches = false
  let motionListeners = new Set<() => void>()
  let hiddenValue = false

  beforeEach(() => {
    shouldFailLoad = false
    currentTimeline = undefined
    onCompleteCb = null
    clearSpy = vi.fn()
    reducedMotionMatches = false
    motionListeners = new Set()
    hiddenValue = false

    createMockTimeline = () => ({
      play: vi.fn(),
      pause: vi.fn(),
      restart: vi.fn(),
      kill: vi.fn(),
      progress: vi.fn(),
    })

    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: Partial<IntersectionObserverEntry>[]) => void) {
          ioCallback = cb
        }
        observe() {}
        disconnect() {}
      },
    )

    vi.stubGlobal("matchMedia", () => ({
      get matches() {
        return reducedMotionMatches
      },
      addEventListener: (_: string, fn: () => void) => motionListeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => motionListeners.delete(fn),
    }))

    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenValue,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function emitIntersection(isIntersecting: boolean, intersectionRatio = isIntersecting ? 0.8 : 0) {
    act(() => {
      ioCallback?.([{ isIntersecting, intersectionRatio }])
    })
  }

  function setReducedMotion(next: boolean) {
    reducedMotionMatches = next
    act(() => {
      for (const listener of motionListeners) listener()
    })
  }

  function setDocumentHidden(next: boolean) {
    hiddenValue = next
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
  }

  it("loads lazily when active and visible, supports Play/Pause/Replay/Ended, and pauses offscreen and on tab hide", async () => {
    const { rerender, unmount } = render(<FaqConnectMachineReplay active={true} />)
    const figure = screen.getByTestId("faq-connect-machine-replay")

    expect(figure).toHaveAttribute("data-demo-status", "static")
    emitIntersection(true)

    await waitFor(() => {
      expect(figure).toHaveAttribute("data-demo-status", "playing")
      expect(currentTimeline?.play).toHaveBeenCalledTimes(1)
    })
    const timeline = currentTimeline!

    // Manual pause -> button flips to Play, and offscreen/onscreen respects manual pause
    fireEvent.click(screen.getByRole("button", { name: "Pause Connect a machine replay" }))
    expect(figure).toHaveAttribute("data-demo-status", "paused")
    expect(timeline.pause).toHaveBeenCalled()

    emitIntersection(false)
    emitIntersection(true)
    expect(figure).toHaveAttribute("data-demo-status", "paused")

    // Manual Play resumes
    fireEvent.click(screen.getByRole("button", { name: "Play Connect a machine replay" }))
    expect(figure).toHaveAttribute("data-demo-status", "playing")

    // Offscreen IntersectionObserver pauses automatically, returning onscreen resumes
    const pauseCount = timeline.pause.mock.calls.length
    emitIntersection(false)
    expect(figure).toHaveAttribute("data-demo-status", "paused")
    expect(timeline.pause.mock.calls.length).toBeGreaterThan(pauseCount)

    const playCount = timeline.play.mock.calls.length
    emitIntersection(true)
    expect(figure).toHaveAttribute("data-demo-status", "playing")
    expect(timeline.play.mock.calls.length).toBeGreaterThan(playCount)

    // Visibility change pauses when hidden and resumes when visible
    setDocumentHidden(true)
    expect(figure).toHaveAttribute("data-demo-status", "paused")
    setDocumentHidden(false)
    expect(figure).toHaveAttribute("data-demo-status", "playing")

    // Collapse while playing pauses and keeps button synced when reopened
    rerender(<FaqConnectMachineReplay active={false} />)
    expect(figure).toHaveAttribute("data-demo-status", "paused")
    // Visibility change while collapsed stays paused
    setDocumentHidden(true)
    setDocumentHidden(false)
    expect(figure).toHaveAttribute("data-demo-status", "paused")

    rerender(<FaqConnectMachineReplay active={true} />)
    expect(figure).toHaveAttribute("data-demo-status", "playing")

    // Complete -> ended -> Play restarts; Replay restarts
    act(() => { onCompleteCb?.() })
    expect(figure).toHaveAttribute("data-demo-status", "ended")
    fireEvent.click(screen.getByRole("button", { name: "Play Connect a machine replay" }))
    expect(timeline.restart).toHaveBeenCalledTimes(1)
    expect(figure).toHaveAttribute("data-demo-status", "playing")

    fireEvent.click(screen.getByRole("button", { name: "Replay Connect a machine" }))
    expect(timeline.restart).toHaveBeenCalledTimes(2)

    unmount()
    expect(timeline.kill).toHaveBeenCalled()
  })

  it("keeps button and playback synced when collapsed during in-flight load and re-expanded", async () => {
    const { rerender } = render(<FaqConnectMachineReplay active={true} />)
    const figure = screen.getByTestId("faq-connect-machine-replay")

    emitIntersection(true)
    // Collapse immediately before dynamic import microtask resolves
    rerender(<FaqConnectMachineReplay active={false} />)

    await waitFor(() => {
      expect(currentTimeline?.progress).toHaveBeenCalledWith(0.001, false)
      expect(figure).toHaveAttribute("data-demo-status", "paused")
      expect(screen.getByRole("button", { name: "Play Connect a machine replay" })).toBeInTheDocument()
    })

    // Re-expand -> timeline plays AND button flips to Pause
    rerender(<FaqConnectMachineReplay active={true} />)
    expect(currentTimeline?.play).toHaveBeenCalled()
    expect(figure).toHaveAttribute("data-demo-status", "playing")
    expect(screen.getByRole("button", { name: "Pause Connect a machine replay" })).toBeInTheDocument()
  })

  it("skips GSAP under reduced motion and clears inline styles when toggled ON mid-session", async () => {
    reducedMotionMatches = true
    render(<FaqConnectMachineReplay active={true} />)
    const figure = screen.getByTestId("faq-connect-machine-replay")
    emitIntersection(true)

    await act(async () => { await Promise.resolve() })
    expect(figure).toHaveAttribute("data-demo-status", "static")
    expect(onCompleteCb).toBeNull()

    // Toggle reduced motion OFF -> loads and plays
    setReducedMotion(false)
    await waitFor(() => expect(figure).toHaveAttribute("data-demo-status", "playing"))

    // Toggle reduced motion ON mid-session -> kills timeline and clears inline styles
    setReducedMotion(true)
    expect(currentTimeline?.kill).toHaveBeenCalled()
    expect(clearSpy).toHaveBeenCalledTimes(1)
    expect(figure).toHaveAttribute("data-demo-status", "static")
  })

  it("shows Retry replay on load failure and recovers on click", async () => {
    shouldFailLoad = true
    render(<FaqConnectMachineReplay active={true} />)
    const figure = screen.getByTestId("faq-connect-machine-replay")
    emitIntersection(true)

    await waitFor(() => expect(figure).toHaveAttribute("data-demo-status", "failed"))
    const retryBtn = screen.getByRole("button", { name: "Retry replay" })

    shouldFailLoad = false
    fireEvent.click(retryBtn)

    await waitFor(() => expect(figure).toHaveAttribute("data-demo-status", "playing"))
  })
})
