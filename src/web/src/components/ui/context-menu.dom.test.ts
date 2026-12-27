import { createElement, type ReactElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"

const policy = vi.hoisted(() => ({ disposition: vi.fn() }))
const hoverCapable = vi.hoisted(() => ({ value: true }))
const captures = vi.hoisted(() => ({ root: vi.fn(), trigger: vi.fn() }))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverCapable.value,
}))

vi.mock("@/components/runtime/authenticated-context-menu-boundary", () => ({
  useAuthenticatedContextMenuPolicy: () => policy,
}))

vi.mock("@base-ui/react/context-menu", async () => {
  const ReactModule = await import("react")
  return {
    ContextMenu: {
      Root: ({ children, ...props }: { children?: ReactNode }) => {
        const child = children as ReactElement<{ render?: ReactElement<{ id?: string }> }> | undefined
        captures.root({ ...props, __id: child?.props.render?.props.id ?? "trigger" })
        return ReactModule.createElement("div", { "data-context-root": "" }, children)
      },
      Trigger: ({ render, children, ...props }: {
        render?: ReactElement<{ id?: string; renderProp?: ReactElement<{ id?: string }> }>
        children?: ReactNode
      }) => {
        captures.trigger({ ...props, __id: render?.props.renderProp?.props.id ?? render?.props.id ?? "trigger" })
        return ReactModule.cloneElement(render ?? ReactModule.createElement("div"), props, children)
      },
      Portal: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("mock-portal", null, children),
      Backdrop: ({ children, ...props }: { children?: ReactNode; className?: string; "data-slot"?: string }) =>
        ReactModule.createElement("div", props, children),
      Positioner: ({ children, className }: { children?: ReactNode; className?: string }) =>
        ReactModule.createElement("div", { "data-mock-positioner": "", className }, children),
      Popup: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("mock-popup", null, children),
      SubmenuRoot: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("div", { "data-context-sub": "" }, children),
    },
  }
})

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuTrigger,
  isKeyboardContextMenu,
  isSecondaryContextPointer,
  nativeContextGestureMatches,
} from "./context-menu"

type Listener = EventListenerOrEventListenerObject

function pointerEvent({
  pointerId = 1,
  button = 2,
  ctrlKey = false,
  clientX = 20,
  clientY = 30,
}: {
  pointerId?: number
  button?: number
  ctrlKey?: boolean
  clientX?: number
  clientY?: number
} = {}) {
  return {
    pointerId,
    pointerType: "mouse",
    button,
    ctrlKey,
    clientX,
    clientY,
    timeStamp: 100,
  } as PointerEvent
}

function triggerTree(disabled = false, id = "trigger") {
  return createElement(
    ContextMenu,
    { disabled },
    createElement(ContextMenuTrigger, {
      render: createElement("button", { id }),
    }),
  )
}

function capturedNode(capture: ReturnType<typeof vi.fn>, id = "trigger") {
  return {
    get props() {
      const props = capture.mock.calls
        .toReversed()
        .map(([value]) => value as Record<string, unknown>)
        .find((value) => value.__id === id)
      if (!props) throw new Error(`Expected captured props for ${id}`)
      return props as Record<string, unknown> & {
        disabled?: boolean
        highlightItemOnHover?: boolean
        onOpenChange?: (open: boolean, details: { isCanceled: boolean; event?: Event }) => void
        onContextMenu: (event: unknown) => void
        onKeyDown: (event: unknown) => void
        onPointerDownCapture: (event: unknown) => void
        onPointerLeave: (event: unknown) => void
        onTouchStart: (event: unknown) => void
        onTouchEnd: (event: unknown) => void
        onTouchCancel: (event: unknown) => void
      }
    },
  }
}

function handlers(_renderer: unknown, id = "trigger") {
  return {
    root: capturedNode(captures.root, id),
    trigger: capturedNode(captures.trigger, id),
  }
}

function syntheticPointer(nativeEvent: PointerEvent, currentTarget: EventTarget) {
  return { nativeEvent, currentTarget }
}

function syntheticContext(nativeEvent: PointerEvent, currentTarget: EventTarget) {
  return {
    nativeEvent,
    currentTarget,
    preventBaseUIHandler: vi.fn(),
  }
}

describe("ContextMenu native gesture bypass", () => {
  const listeners = new Map<string, Set<Listener>>()
  const addEventListener = vi.fn((type: string, listener: Listener) => {
    const current = listeners.get(type) ?? new Set()
    current.add(listener)
    listeners.set(type, current)
  })
  const removeEventListener = vi.fn((type: string, listener: Listener) => {
    listeners.get(type)?.delete(listener)
  })

  beforeEach(() => {
    policy.disposition.mockReset()
    hoverCapable.value = true
    listeners.clear()
    addEventListener.mockClear()
    removeEventListener.mockClear()
    captures.root.mockClear()
    captures.trigger.mockClear()
    const realAdd = window.addEventListener.bind(window)
    const realRemove = window.removeEventListener.bind(window)
    vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
      if (["pointerup", "pointercancel", "blur"].includes(type)) {
        addEventListener(type, listener)
        return
      }
      realAdd(type, listener, options)
    })
    vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, options) => {
      if (["pointerup", "pointercancel", "blur"].includes(type)) {
        removeEventListener(type, listener)
        return
      }
      realRemove(type, listener, options)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("recognizes right-click and control-click only", () => {
    expect(isSecondaryContextPointer({ button: 2, ctrlKey: false } as MouseEvent)).toBe(true)
    expect(isSecondaryContextPointer({ button: 0, ctrlKey: true } as MouseEvent)).toBe(true)
    expect(isSecondaryContextPointer({ button: 0, ctrlKey: false } as MouseEvent)).toBe(false)
    expect(isSecondaryContextPointer({ button: 1, ctrlKey: false } as MouseEvent)).toBe(false)
  })

  it("recognizes the keyboard menu key and Shift+F10 only", () => {
    expect(isKeyboardContextMenu({ key: "ContextMenu", shiftKey: false } as KeyboardEvent)).toBe(true)
    expect(isKeyboardContextMenu({ key: "F10", shiftKey: true } as KeyboardEvent)).toBe(true)
    expect(isKeyboardContextMenu({ key: "F10", shiftKey: false } as KeyboardEvent)).toBe(false)
    expect(isKeyboardContextMenu({ key: "Enter", shiftKey: true } as KeyboardEvent)).toBe(false)
  })

  it("routes keyboard activation through contextmenu without overriding caller cancellation", async () => {
    policy.disposition.mockReturnValue("product")
    const dispatched: Event[] = []
    const source = {
      dispatchEvent: vi.fn((event: Event) => {
        dispatched.push(event)
        return true
      }),
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 40, height: 20 }),
    }
    class ContextEvent {
      type: string
      bubbles: boolean
      cancelable: boolean
      button: number
      clientX: number
      clientY: number

      constructor(type: string, init: MouseEventInit) {
        this.type = type
        this.bubbles = init.bubbles ?? false
        this.cancelable = init.cancelable ?? false
        this.button = init.button ?? 0
        this.clientX = init.clientX ?? 0
        this.clientY = init.clientY ?? 0
      }
    }
    vi.stubGlobal("MouseEvent", ContextEvent)
    const renderer = render(triggerTree())
    const preventDefault = vi.fn()
    handlers(renderer).trigger.props.onKeyDown({
      currentTarget: source,
      defaultPrevented: false,
      nativeEvent: { key: "F10", shiftKey: true },
      preventDefault,
    })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(source.dispatchEvent).toHaveBeenCalledOnce()
    expect(dispatched[0]).toMatchObject({
      type: "contextmenu",
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: 30,
      clientY: 30,
    })

    const callerCancelled = vi.fn((event: { preventDefault(): void }) => event.preventDefault())
    renderer.rerender(createElement(
      ContextMenu,
      null,
      createElement(ContextMenuTrigger, {
        onKeyDown: callerCancelled,
        render: createElement("button", { id: "trigger" }),
      }),
    ))
    const cancelledEvent = {
      currentTarget: source,
      defaultPrevented: false,
      nativeEvent: { key: "ContextMenu", shiftKey: false },
      preventDefault() {
        this.defaultPrevented = true
      },
    }
    handlers(renderer).trigger.props.onKeyDown(cancelledEvent)
    expect(callerCancelled).toHaveBeenCalledOnce()
    expect(source.dispatchEvent).toHaveBeenCalledOnce()
    renderer.unmount()
  })

  it("matches source and pointer identity with a MouseEvent fallback", () => {
    const source = new EventTarget()
    const gesture = {
      token: 1,
      source,
      pointerId: 7,
      pointerType: "mouse",
      button: 2,
      ctrlKey: false,
      startedAt: 1,
      clientX: 2,
      clientY: 3,
    }
    expect(nativeContextGestureMatches(gesture, pointerEvent({ pointerId: 7 }), source)).toBe(true)
    expect(nativeContextGestureMatches(gesture, pointerEvent({ pointerId: 8 }), source)).toBe(false)
    expect(nativeContextGestureMatches(gesture, pointerEvent({ pointerId: 7 }), new EventTarget())).toBe(false)
    expect(nativeContextGestureMatches(
      { ...gesture, pointerId: null },
      { button: 2, ctrlKey: false } as MouseEvent,
      source,
    )).toBe(true)
  })

  it("disables for one matching native gesture and restores the next custom gesture", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree())
    const source = new EventTarget()
    const nativeEvent = pointerEvent()
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(syntheticPointer(nativeEvent, source))
    })
    expect(handlers(renderer).root.props.disabled).toBe(true)

    const contextEvent = syntheticContext(nativeEvent, source)
    await act(async () => {
      handlers(renderer).trigger.props.onContextMenu(contextEvent)
    })
    expect(contextEvent.preventBaseUIHandler).toHaveBeenCalledOnce()
    expect(handlers(renderer).root.props.disabled).toBe(false)

    policy.disposition.mockReturnValue("product")
    const nextContext = syntheticContext(pointerEvent(), source)
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(syntheticPointer(pointerEvent(), source))
      handlers(renderer).trigger.props.onContextMenu(nextContext)
    })
    expect(nextContext.preventBaseUIHandler).not.toHaveBeenCalled()
    expect(handlers(renderer).root.props.disabled).toBe(false)
    renderer.unmount()
  })

  it("clears a stale arm on mismatched contextmenu without consuming it", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree())
    const source = new EventTarget()
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(
        syntheticPointer(pointerEvent({ pointerId: 1 }), source),
      )
    })
    const mismatch = syntheticContext(pointerEvent({ pointerId: 2 }), source)
    await act(async () => handlers(renderer).trigger.props.onContextMenu(mismatch))
    expect(mismatch.preventBaseUIHandler).not.toHaveBeenCalled()
    expect(handlers(renderer).root.props.disabled).toBe(false)
    renderer.unmount()
  })

  it("keeps a different trigger root enabled while another root is armed", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(createElement(
      "section",
      null,
      triggerTree(false, "first"),
      triggerTree(false, "second"),
    ))
    const roots = [capturedNode(captures.root, "first"), capturedNode(captures.root, "second")]
    const triggers = [capturedNode(captures.trigger, "first"), capturedNode(captures.trigger, "second")]
    const firstSource = new EventTarget()
    await act(async () => {
      triggers[0]!.props.onPointerDownCapture(syntheticPointer(pointerEvent(), firstSource))
    })
    expect(roots[0]!.props.disabled).toBe(true)
    expect(roots[1]!.props.disabled).toBe(false)

    policy.disposition.mockReturnValue("product")
    const secondContext = syntheticContext(pointerEvent(), new EventTarget())
    await act(async () => triggers[1]!.props.onContextMenu(secondContext))
    expect(secondContext.preventBaseUIHandler).not.toHaveBeenCalled()
    expect(roots[1]!.props.disabled).toBe(false)

    await act(async () => triggers[0]!.props.onPointerLeave({ currentTarget: firstSource }))
    expect(roots[0]!.props.disabled).toBe(false)
    renderer.unmount()
  })

  it.each(["pointerup", "pointercancel"])("clears on matching global %s", async (type) => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree())
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(
        syntheticPointer(pointerEvent({ pointerId: 4 }), new EventTarget()),
      )
    })
    expect(handlers(renderer).root.props.disabled).toBe(true)
    const listener = [...(listeners.get(type) ?? [])][0] as EventListener
    await act(async () => listener(pointerEvent({ pointerId: 4 })))
    expect(handlers(renderer).root.props.disabled).toBe(false)
    renderer.unmount()
  })

  it("clears on pointer leave and blur", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree())
    const source = new EventTarget()
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(syntheticPointer(pointerEvent(), source))
      handlers(renderer).trigger.props.onPointerLeave({ currentTarget: source })
    })
    expect(handlers(renderer).root.props.disabled).toBe(false)

    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(syntheticPointer(pointerEvent(), source))
    })
    const blur = [...(listeners.get("blur") ?? [])][0] as EventListener
    await act(async () => blur({} as Event))
    expect(handlers(renderer).root.props.disabled).toBe(false)
    renderer.unmount()
  })

  it("fences a late cleanup from an older replaced gesture", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree())
    const source = new EventTarget()
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(
        syntheticPointer(pointerEvent({ pointerId: 1 }), source),
      )
    })
    const stalePointerUp = [...(listeners.get("pointerup") ?? [])][0] as EventListener
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(
        syntheticPointer(pointerEvent({ pointerId: 2 }), source),
      )
    })
    await act(async () => stalePointerUp(pointerEvent({ pointerId: 1 })))
    expect(handlers(renderer).root.props.disabled).toBe(true)

    const currentPointerUp = [...(listeners.get("pointerup") ?? [])][0] as EventListener
    await act(async () => currentPointerUp(pointerEvent({ pointerId: 2 })))
    expect(handlers(renderer).root.props.disabled).toBe(false)
    renderer.unmount()
  })

  it("never overrides caller disabled ownership", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree(true))
    const source = new EventTarget()
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(syntheticPointer(pointerEvent(), source))
    })
    expect(handlers(renderer).root.props.disabled).toBe(true)
    expect(policy.disposition).not.toHaveBeenCalled()

    renderer.rerender(triggerTree(false))
    expect(handlers(renderer).root.props.disabled).toBe(false)
    renderer.unmount()
  })

  it("removes armed global cleanup listeners on unmount", async () => {
    policy.disposition.mockReturnValue("native")
    const renderer = render(triggerTree())
    await act(async () => {
      handlers(renderer).trigger.props.onPointerDownCapture(
        syntheticPointer(pointerEvent(), new EventTarget()),
      )
    })
    expect(listeners.get("pointerup")?.size).toBe(1)
    expect(listeners.get("pointercancel")?.size).toBe(1)
    expect(listeners.get("blur")?.size).toBe(1)
    renderer.unmount()
    expect(listeners.get("pointerup")?.size).toBe(0)
    expect(listeners.get("pointercancel")?.size).toBe(0)
    expect(listeners.get("blur")?.size).toBe(0)
  })

  it("disables hover item highlighting by default on coarse pointers while honoring explicit overrides", () => {
    hoverCapable.value = false
    const renderer = render(triggerTree())
    expect(handlers(renderer).root.props.highlightItemOnHover).toBe(false)

    renderer.rerender(createElement(
      ContextMenu,
      { highlightItemOnHover: true },
      createElement(ContextMenuTrigger, { render: createElement("button", { id: "trigger" }) }),
    ))
    expect(handlers(renderer).root.props.highlightItemOnHover).toBe(true)

    hoverCapable.value = true
    renderer.rerender(triggerTree())
    expect(handlers(renderer).root.props.highlightItemOnHover).toBe(true)
    renderer.unmount()
  })

  it("prevents synthetic touchend clicks only when a touch hold opened the menu", () => {
    const renderer = render(triggerTree())
    const { root, trigger } = handlers(renderer)

    // Short tap without opening: must NOT call preventDefault on touchend.
    const shortEnd = { touches: [], preventDefault: vi.fn() }
    trigger.props.onTouchStart({ touches: [{ identifier: 1 }] })
    trigger.props.onTouchEnd(shortEnd)
    expect(shortEnd.preventDefault).not.toHaveBeenCalled()

    // Long press that opens menu: touchend prevents synthetic mouse/click synthesis.
    const longEnd = { touches: [], preventDefault: vi.fn() }
    trigger.props.onTouchStart({ touches: [{ identifier: 1 }] })
    root.props.onOpenChange?.(true, { isCanceled: false, event: { type: "touchstart" } as Event })
    trigger.props.onTouchEnd(longEnd)
    expect(longEnd.preventDefault).toHaveBeenCalledOnce()

    // Canceled open must NOT suppress touchend.
    const canceledEnd = { touches: [], preventDefault: vi.fn() }
    trigger.props.onTouchStart({ touches: [{ identifier: 1 }] })
    root.props.onOpenChange?.(true, { isCanceled: true, event: { type: "touchstart" } as Event })
    trigger.props.onTouchEnd(canceledEnd)
    expect(canceledEnd.preventDefault).not.toHaveBeenCalled()

    // Menu closed before lift (e.g., drag handoff) must NOT suppress touchend.
    const dragEnd = { touches: [], preventDefault: vi.fn() }
    trigger.props.onTouchStart({ touches: [{ identifier: 1 }] })
    root.props.onOpenChange?.(true, { isCanceled: false, event: { type: "contextmenu" } as Event })
    root.props.onOpenChange?.(false, { isCanceled: false })
    trigger.props.onTouchEnd(dragEnd)
    expect(dragEnd.preventDefault).not.toHaveBeenCalled()

    renderer.unmount()
  })

  it("layers root backdrop and positioner at z-70 above Popover and omits backdrop on submenus", () => {
    const view = render(
      createElement(
        ContextMenu,
        null,
        createElement(
          ContextMenuContent,
          null,
          createElement(
            ContextMenuSub,
            null,
            createElement(ContextMenuSubContent, null, "Sub item"),
          ),
        ),
      ),
    )

    const backdrops = view.container.querySelectorAll<HTMLElement>('[data-slot="context-menu-backdrop"]')
    expect(backdrops).toHaveLength(1)
    expect(backdrops[0]).toHaveClass("fixed", "inset-0", "z-70")
    expect(backdrops[0]).not.toHaveClass("z-50")

    const positioners = view.container.querySelectorAll<HTMLElement>("[data-mock-positioner]")
    expect(positioners).toHaveLength(2)
    for (const positioner of positioners) {
      expect(positioner).toHaveClass("isolate", "z-70")
      expect(positioner).not.toHaveClass("z-50")
    }
    view.unmount()
  })
})
