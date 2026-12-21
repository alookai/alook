import userEvent from "@testing-library/user-event"
import { act as notifyAct } from "@testing-library/react"
import { notifyManager } from "@tanstack/react-query"

notifyManager.setNotifyFunction((notify) => { notifyAct(() => { notify() }) })

export {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
export type {
  RenderHookOptions,
  RenderHookResult,
  RenderOptions,
  RenderResult,
} from "@testing-library/react"

export function setupUser(options?: Parameters<typeof userEvent.setup>[0]) {
  return userEvent.setup(options)
}

type RectInput = {
  bottom?: number
  height?: number
  left?: number
  right?: number
  top?: number
  width?: number
  x?: number
  y?: number
}

type ElementGeometry = RectInput & {
  clientHeight?: number
  clientWidth?: number
  offsetHeight?: number
  offsetWidth?: number
  scrollHeight?: number
  scrollLeft?: number
  scrollTop?: number
  scrollWidth?: number
}

export function mockElementGeometry(
  element: HTMLElement,
  geometry: ElementGeometry,
): () => void {
  const originals = new Map<string, PropertyDescriptor | undefined>()
  const define = (property: string, value: unknown) => {
    originals.set(property, Object.getOwnPropertyDescriptor(element, property))
    Object.defineProperty(element, property, {
      configurable: true,
      value,
      writable: true,
    })
  }

  for (const property of [
    "clientHeight",
    "clientWidth",
    "offsetHeight",
    "offsetWidth",
    "scrollHeight",
    "scrollLeft",
    "scrollTop",
    "scrollWidth",
  ] as const) {
    if (geometry[property] !== undefined) define(property, geometry[property])
  }

  const hasRect = ["bottom", "height", "left", "right", "top", "width", "x", "y"]
    .some((property) => geometry[property as keyof RectInput] !== undefined)
  if (hasRect) {
    const left = geometry.left ?? geometry.x ?? 0
    const top = geometry.top ?? geometry.y ?? 0
    const width = geometry.width ?? Math.max(0, (geometry.right ?? left) - left)
    const height = geometry.height ?? Math.max(0, (geometry.bottom ?? top) - top)
    const rect = {
      bottom: geometry.bottom ?? top + height,
      height,
      left,
      right: geometry.right ?? left + width,
      top,
      width,
      x: geometry.x ?? left,
      y: geometry.y ?? top,
      toJSON: () => ({}),
    }
    define("getBoundingClientRect", () => rect)
  }

  return () => {
    for (const [property, descriptor] of originals) {
      if (descriptor) Object.defineProperty(element, property, descriptor)
      else delete (element as unknown as Record<string, unknown>)[property]
    }
  }
}

export function createMatchMediaMock(
  matches: boolean | ((query: string) => boolean) = false,
  overrides: Partial<MediaQueryList> = {},
): (query: string) => MediaQueryList {
  return (media: string) => {
    const list = {
      media,
      matches: typeof matches === "function" ? matches(media) : matches,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
      ...overrides,
    }
    return list as unknown as MediaQueryList
  }
}

export function installMatchMediaMock(
  matches: boolean | ((query: string) => boolean) = false,
  overrides: Partial<MediaQueryList> = {},
): () => void {
  const original = Object.getOwnPropertyDescriptor(window, "matchMedia")
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: createMatchMediaMock(matches, overrides),
  })
  return () => {
    if (original) Object.defineProperty(window, "matchMedia", original)
    else Reflect.deleteProperty(window, "matchMedia")
  }
}

if (typeof window.matchMedia !== "function") {
  installMatchMediaMock((media) => media.includes("prefers-reduced-motion"))
}
