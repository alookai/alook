import { createElement, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"

const hoverCapable = vi.hoisted(() => ({ value: true }))
const captures = vi.hoisted(() => ({ root: vi.fn(), sub: vi.fn() }))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverCapable.value,
}))

vi.mock("@base-ui/react/menu", async () => {
  const ReactModule = await import("react")
  return {
    Menu: {
      Root: ({ children, ...props }: { children?: ReactNode }) => {
        captures.root(props)
        return ReactModule.createElement("div", { "data-menu-root": "" }, children)
      },
      SubmenuRoot: ({ children, ...props }: { children?: ReactNode }) => {
        captures.sub(props)
        return ReactModule.createElement("div", { "data-menu-sub": "" }, children)
      },
      Portal: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("mock-portal", null, children),
      Positioner: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("mock-positioner", null, children),
      Popup: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("mock-popup", null, children),
      Trigger: ({ children }: { children?: ReactNode }) =>
        ReactModule.createElement("button", { type: "button" }, children),
    },
  }
})

import { DropdownMenu, DropdownMenuSub } from "./dropdown-menu"

function latestProps(mockFn: ReturnType<typeof vi.fn>) {
  return mockFn.mock.calls.at(-1)?.[0] as { highlightItemOnHover?: boolean }
}

describe("DropdownMenu mobile hover highlight defaults", () => {
  beforeEach(() => {
    hoverCapable.value = true
    captures.root.mockClear()
    captures.sub.mockClear()
  })

  it("disables highlightItemOnHover by default on coarse pointers and honors explicit overrides on root and submenu", () => {
    hoverCapable.value = false
    const view = render(
      createElement(
        DropdownMenu,
        null,
        createElement(DropdownMenuSub, null),
      ),
    )
    expect(latestProps(captures.root).highlightItemOnHover).toBe(false)
    expect(latestProps(captures.sub).highlightItemOnHover).toBe(false)

    view.rerender(
      createElement(
        DropdownMenu,
        { highlightItemOnHover: true },
        createElement(DropdownMenuSub, { highlightItemOnHover: true }),
      ),
    )
    expect(latestProps(captures.root).highlightItemOnHover).toBe(true)
    expect(latestProps(captures.sub).highlightItemOnHover).toBe(true)

    hoverCapable.value = true
    view.rerender(
      createElement(
        DropdownMenu,
        null,
        createElement(DropdownMenuSub, null),
      ),
    )
    expect(latestProps(captures.root).highlightItemOnHover).toBe(true)
    expect(latestProps(captures.sub).highlightItemOnHover).toBe(true)

    view.rerender(
      createElement(
        DropdownMenu,
        { highlightItemOnHover: false },
        createElement(DropdownMenuSub, { highlightItemOnHover: false }),
      ),
    )
    expect(latestProps(captures.root).highlightItemOnHover).toBe(false)
    expect(latestProps(captures.sub).highlightItemOnHover).toBe(false)

    view.unmount()
  })
})
