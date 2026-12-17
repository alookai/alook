import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { NumberTicker } from "./number-ticker"

interface RecordedAnimation {
  element: HTMLElement
  keyframes: Keyframe[]
  options: KeyframeAnimationOptions
  animation: Animation
  cancel: ReturnType<typeof vi.fn>
  finish: () => void
  rejectCancel: () => void
}

function installMockAnimate() {
  const original = HTMLElement.prototype.animate
  const recorded: RecordedAnimation[] = []

  HTMLElement.prototype.animate = function mockAnimate(
    this: HTMLElement,
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    let resolveFinished!: (value: Animation) => void
    let rejectFinished!: (reason?: unknown) => void
    const finished = new Promise<Animation>((resolve, reject) => {
      resolveFinished = resolve
      rejectFinished = reject
    })
    // Prevent unhandled rejection noise when tests cancel animations.
    void finished.catch(() => {})

    let playState: AnimationPlayState = "running"
    const cancel = vi.fn(() => {
      if (playState === "idle") return
      playState = "idle"
      rejectFinished(new DOMException("cancelled", "AbortError"))
    })

    const animation = {
      get playState() {
        return playState
      },
      pending: false,
      finished,
      cancel,
    } as unknown as Animation

    recorded.push({
      element: this,
      keyframes: Array.isArray(keyframes) ? keyframes : [],
      options: typeof options === "number" ? { duration: options } : (options ?? {}),
      animation,
      cancel,
      finish: () => {
        if (playState === "idle" || playState === "finished") return
        playState = "finished"
        resolveFinished(animation)
      },
      rejectCancel: () => cancel(),
    })

    return animation
  }

  return {
    recorded,
    restore: () => {
      HTMLElement.prototype.animate = original
    },
  }
}

function installMotionMatchMedia(reduced: boolean) {
  const original = window.matchMedia
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: reduced && query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  return () => {
    window.matchMedia = original
  }
}

describe("NumberTicker", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
    vi.restoreAllMocks()
  })

  it("formats integers, compact values, decimals, zero, and negatives with exact resting textContent", () => {
    const view = render(<NumberTicker value={1234} />)
    const host = () => view.container.querySelector<HTMLElement>('[data-slot="number-ticker"]')!

    expect(host()).toHaveAttribute("role", "img")
    expect(host()).toHaveAttribute("aria-label", "1,234")
    expect(host().textContent).toBe("1,234")
    expect(host().querySelector(".sr-only")).toBeNull()
    expect(host().querySelector('[aria-hidden="true"]')).not.toBeNull()
    expect(
      Array.from(host().querySelectorAll('[data-ticker-part="active"]')).map((node) => node.textContent).join(""),
    ).toBe("1,234")
    expect(host().querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)

    view.rerender(<NumberTicker value={4200} compact />)
    expect(host()).toHaveAttribute("aria-label", "4K")
    expect(host().textContent).toBe("4K")

    view.rerender(<NumberTicker value={4200} compact decimals={1} />)
    expect(host()).toHaveAttribute("aria-label", "4.2K")
    expect(host().textContent).toBe("4.2K")

    view.rerender(<NumberTicker value={0.75} decimals={2} />)
    expect(host()).toHaveAttribute("aria-label", "0.75")
    expect(host().textContent).toBe("0.75")

    view.rerender(<NumberTicker value={-0} />)
    expect(host()).toHaveAttribute("aria-label", "0")
    expect(host().textContent).toBe("0")

    view.rerender(<NumberTicker value={-12} />)
    expect(host()).toHaveAttribute("aria-label", "-12")
    expect(host().textContent).toBe("-12")
  })

  it("animates only changed columns using compositor-only WAAPI keyframes, removes exiting ghosts on settle, and dispatches lifecycle events", async () => {
    cleanups.push(installMotionMatchMedia(false))
    const mock = installMockAnimate()
    cleanups.push(mock.restore)

    const view = render(<NumberTicker value={18} duration={260} />)
    const host = view.container.querySelector<HTMLElement>('[data-slot="number-ticker"]')!
    const onStart = vi.fn()
    const onFinish = vi.fn()
    host.addEventListener("animationsstart", onStart)
    host.addEventListener("animationsfinish", onFinish)

    expect(mock.recorded).toHaveLength(0)
    expect(onStart).not.toHaveBeenCalled()

    view.rerender(<NumberTicker value={19} duration={260} />)

    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onFinish).not.toHaveBeenCalled()
    // Only ones column changed: ghost (transform + opacity) + active (transform + opacity) = 4 animations.
    expect(mock.recorded).toHaveLength(4)

    for (const call of mock.recorded) {
      expect(call.options.fill).toBe("none")
      for (const frame of call.keyframes) {
        const keys = Object.keys(frame)
        expect(keys.every((key) => key === "transform" || key === "opacity")).toBe(true)
        if (typeof frame.transform === "string") {
          expect(frame.transform.startsWith("translate3d(")).toBe(true)
        }
      }
    }

    const activeText = Array.from(host.querySelectorAll('[data-ticker-part="active"]'))
      .map((node) => node.textContent)
      .join("")
    expect(activeText).toBe("19")
    const ghosts = host.querySelectorAll('[data-ticker-part="exiting"]')
    expect(ghosts).toHaveLength(1)
    expect(ghosts[0]?.textContent).toBe("8")

    await act(async () => {
      for (const call of mock.recorded) call.finish()
      await Promise.resolve()
    })

    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)
    expect(host.textContent).toBe("19")

    // Reverse direction (19 -> 18) animates downward.
    const priorCount = mock.recorded.length
    view.rerender(<NumberTicker value={18} duration={260} />)
    const downCalls = mock.recorded.slice(priorCount)
    expect(downCalls).toHaveLength(4)
    const activeTransform = downCalls.find(
      (call) => call.element.getAttribute("data-ticker-part") === "active" && call.keyframes[0]?.transform,
    )
    expect(activeTransform?.keyframes[0]?.transform).toBe("translate3d(0, -100%, 0)")

    await act(async () => {
      for (const call of downCalls) call.finish()
      await Promise.resolve()
    })
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)
    expect(host.textContent).toBe("18")
  })

  it("handles digit-width expansion and contraction cleanly without residual ghosts", async () => {
    cleanups.push(installMotionMatchMedia(false))
    const mock = installMockAnimate()
    cleanups.push(mock.restore)

    const view = render(<NumberTicker value={9} />)
    const host = view.container.querySelector<HTMLElement>('[data-slot="number-ticker"]')!

    view.rerender(<NumberTicker value={10} />)
    // int:1 ("1") enters without ghost (2 anims); int:0 ("9" -> "0") has ghost + active (4 anims) = 6 total.
    expect(mock.recorded).toHaveLength(6)
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(1)
    expect(host.querySelector('[data-ticker-part="exiting"]')?.textContent).toBe("9")

    await act(async () => {
      for (const call of mock.recorded) call.finish()
      await Promise.resolve()
    })
    expect(host.textContent).toBe("10")
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)

    const beforeShrink = mock.recorded.length
    view.rerender(<NumberTicker value={9} />)
    const shrinkCalls = mock.recorded.slice(beforeShrink)
    expect(shrinkCalls).toHaveLength(4)

    await act(async () => {
      for (const call of shrinkCalls) call.finish()
      await Promise.resolve()
    })
    expect(host.textContent).toBe("9")
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)
  })

  it("cancels and replaces in-flight animations cleanly under rapid updates and on unmount", async () => {
    cleanups.push(installMotionMatchMedia(false))
    const mock = installMockAnimate()
    cleanups.push(mock.restore)

    const view = render(<NumberTicker value={18} duration={260} />)
    const host = view.container.querySelector<HTMLElement>('[data-slot="number-ticker"]')!
    const onStart = vi.fn()
    const onFinish = vi.fn()
    host.addEventListener("animationsstart", onStart)
    host.addEventListener("animationsfinish", onFinish)

    view.rerender(<NumberTicker value={19} duration={260} />)
    const firstRoll = mock.recorded.slice()
    expect(firstRoll).toHaveLength(4)
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(1)

    // Rapid second update before first roll finishes.
    view.rerender(<NumberTicker value={20} duration={260} />)
    for (const call of firstRoll) {
      expect(call.cancel).toHaveBeenCalledTimes(1)
    }

    const secondRoll = mock.recorded.slice(firstRoll.length)
    expect(secondRoll).toHaveLength(8) // Both digits ("1"->"2" and "9"->"0") rolled.
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(2)

    await act(async () => {
      await Promise.resolve()
    })
    // Cancelled first roll must never emit a spurious animationsfinish.
    expect(onFinish).not.toHaveBeenCalled()

    await act(async () => {
      for (const call of secondRoll) call.finish()
      await Promise.resolve()
    })
    expect(onStart).toHaveBeenCalledTimes(2)
    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)
    expect(host.textContent).toBe("20")

    // Unmount mid-roll cancels active animations and suppresses post-unmount finish event.
    const beforeThird = mock.recorded.length
    view.rerender(<NumberTicker value={21} duration={260} />)
    const thirdRoll = mock.recorded.slice(beforeThird)
    expect(thirdRoll).toHaveLength(4)

    view.unmount()
    for (const call of thirdRoll) {
      expect(call.cancel).toHaveBeenCalledTimes(1)
    }
    await act(async () => {
      await Promise.resolve()
    })
    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it("respects prefers-reduced-motion and duration=0 with zero WAAPI calls", () => {
    const mock = installMockAnimate()
    cleanups.push(mock.restore)
    cleanups.push(installMotionMatchMedia(true))

    const view = render(<NumberTicker value={5} duration={260} />)
    const host = view.container.querySelector<HTMLElement>('[data-slot="number-ticker"]')!
    const onStart = vi.fn()
    host.addEventListener("animationsstart", onStart)

    view.rerender(<NumberTicker value={6} duration={260} />)
    expect(mock.recorded).toHaveLength(0)
    expect(onStart).not.toHaveBeenCalled()
    expect(host.textContent).toBe("6")
    expect(host.querySelectorAll('[data-ticker-part="exiting"]')).toHaveLength(0)

    // With motion enabled, duration=0 still snaps with 0 WAAPI calls.
    cleanups.push(installMotionMatchMedia(false))
    view.rerender(<NumberTicker value={7} duration={0} />)
    expect(mock.recorded).toHaveLength(0)
    expect(onStart).not.toHaveBeenCalled()
    expect(host.textContent).toBe("7")
  })
})
