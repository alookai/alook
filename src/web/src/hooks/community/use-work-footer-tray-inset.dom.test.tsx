import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { useWorkFooterTrayInset } from "./use-work-footer-tray-inset"

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  readonly callback: ResizeObserverCallback
  readonly observed = new Set<Element>()
  disconnected = false

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.observed.add(target)
  }

  unobserve(target: Element) {
    this.observed.delete(target)
  }

  disconnect() {
    this.disconnected = true
    this.observed.clear()
  }

  trigger(entries: Array<{ target: Element; blockSize?: number; height?: number }>) {
    const payload = entries.map((entry) => ({
      target: entry.target,
      contentRect: { height: entry.height ?? entry.blockSize ?? 0 } as DOMRectReadOnly,
      borderBoxSize: entry.blockSize !== undefined
        ? ([{ blockSize: entry.blockSize, inlineSize: 600 }] as unknown as ReadonlyArray<ResizeObserverSize>)
        : ([] as unknown as ReadonlyArray<ResizeObserverSize>),
      contentBoxSize: [] as unknown as ReadonlyArray<ResizeObserverSize>,
      devicePixelContentBoxSize: [] as unknown as ReadonlyArray<ResizeObserverSize>,
    })) as ResizeObserverEntry[]
    this.callback(payload, this as unknown as ResizeObserver)
  }
}

function Harness({
  spacerKey = "ch_1",
  showChips = false,
  showCard = false,
}: {
  spacerKey?: string
  showChips?: boolean
  showCard?: boolean
}) {
  const { bindOverlay, bindSpacer } = useWorkFooterTrayInset()
  return (
    <div>
      <div key={spacerKey} ref={bindSpacer} data-testid="spacer" />
      <div ref={bindOverlay} data-testid="overlay">
        {showCard && <div data-testid="card">Pending input</div>}
        {showChips && <div data-testid="chips">Subagents chip</div>}
      </div>
    </div>
  )
}

describe("useWorkFooterTrayInset", () => {
  const originalResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    MockResizeObserver.instances = []
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
  })

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver
  })

  it("aggregates direct overlay child heights into spacer without re-rendering, handles child add/remove, rebinds spacer across channel switches, and disconnects on unmount", async () => {
    const view = render(<Harness showChips />)
    expect(MockResizeObserver.instances).toHaveLength(1)
    const ro = MockResizeObserver.instances[0]!
    const chips = view.getByTestId("chips")
    const spacer = view.getByTestId("spacer")

    expect(ro.observed.has(chips)).toBe(true)
    expect(spacer.style.height).toBe("0px")

    act(() => {
      ro.trigger([{ target: chips, blockSize: 34 }])
    })
    expect(spacer.style.height).toBe("34px")

    view.rerender(<Harness showChips showCard />)
    await act(async () => {
      await Promise.resolve()
    })
    const card = view.getByTestId("card")
    expect(ro.observed.has(card)).toBe(true)
    expect(ro.observed.has(chips)).toBe(true)
    expect(spacer.style.height).toBe("34px")

    act(() => {
      ro.trigger([{ target: card, blockSize: 155.4 }])
    })
    expect(spacer.style.height).toBe("190px")

    // Rebinding spacer on channel switch immediately restores current inset height on the new DOM node
    view.rerender(<Harness spacerKey="ch_2" showChips showCard />)
    expect(view.getByTestId("spacer").style.height).toBe("190px")

    // Removing card subtracts its height immediately via MutationObserver
    view.rerender(<Harness spacerKey="ch_2" showChips showCard={false} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(ro.observed.has(card)).toBe(false)
    expect(view.getByTestId("spacer").style.height).toBe("34px")

    // Removing all children resets spacer height to 0px
    view.rerender(<Harness spacerKey="ch_2" showChips={false} showCard={false} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(view.getByTestId("spacer").style.height).toBe("0px")

    // Unmount disconnects ResizeObserver with zero leaks
    const disconnectSpy = vi.spyOn(ro, "disconnect")
    view.unmount()
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(ro.disconnected).toBe(true)
  })
})
