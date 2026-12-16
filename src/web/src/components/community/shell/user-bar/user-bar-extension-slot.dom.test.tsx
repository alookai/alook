import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS } from "../shell-frame-geometry"
import { UserBarExtensionSlot } from "./user-bar-extension-slot"
import type { UserBarUpdateState } from "./user-bar-extension-state"

function update(
  values: Partial<UserBarUpdateState> = {},
): UserBarUpdateState {
  return {
    phase: "expanded",
    targetMachineIds: ["machine-1"],
    acceptedMachineIds: [],
    failedMachineIds: [],
    pendingMachineIds: [],
    ...values,
  }
}

const machines = [{
  id: "machine-1",
  hostname: "studio-mac",
  displayName: "Studio Mac",
  platform: "darwin",
  arch: "arm64",
  osRelease: "26.0",
  daemonVersion: "0.1.34",
  lastSeenAt: null,
  status: "online" as const,
  availableRuntimes: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}]

describe("UserBarExtensionSlot", () => {
  it("renders profile content inside the slot with bounded max-height", () => {
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "profile",
      profile: createElement("div", { "data-testid": "profile-content" }, "Profile"),
      update: null,
      eligibleMachines: [],
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "slot",
    }))

    const slot = renderer.getByTestId(tid.userBarExtension)
    expect(slot.style.maxHeight).toContain("28rem")
    expect(slot.style.height).toBe("")
    expect(renderer.getByTestId("profile-content")).toBeInTheDocument()

    // Desktop popup profile must stay unframed (no outer border/bg/padding shell)
    // so ProfileCard owns the single outer frame matching chat-avatar profile popups.
    renderer.rerender(createElement(UserBarExtensionSlot, {
      active: "profile",
      profile: createElement("div", { "data-testid": "profile-content" }, "Profile"),
      update: null,
      eligibleMachines: [],
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "popup",
    }))
    expect(slot.className).not.toContain("border-border/40")
    expect(slot.className).not.toContain("bg-popover")
    expect(slot.className).not.toContain("rounded-xl")
    expect(slot.firstElementChild).not.toHaveClass("p-2")
  })

  it("disables dismissal and focus while retained for the closing animation", async () => {
    const onDismiss = vi.fn()
    const onInitialFocus = vi.fn()
    const props = {
      active: "profile" as const,
      profile: createElement("div", null, "Profile"),
      update: null,
      eligibleMachines: [],
      onDismiss,
      onRequestUpdate: vi.fn(),
      onInitialFocus,
    }
    const renderer = render(createElement(UserBarExtensionSlot, props))
    renderer.rerender(createElement(UserBarExtensionSlot, {
      ...props, interactive: false, focusOnOpen: true,
    }))
    await act(async () => {
      document.body.click()
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(onDismiss).not.toHaveBeenCalled()
    expect(onInitialFocus).not.toHaveBeenCalled()
    expect(renderer.getByText("Profile")).toBeInTheDocument()
  })

  it("renders only the active Inbox occupant in the frameless bounded Dock surface", () => {
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", { "data-testid": "inbox-content" }, "Inbox content"),
      profile: createElement("div", { "data-testid": "profile-content" }),
      update: update(),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
    }))

    const slot = renderer.getByTestId(tid.userBarExtension)
    expect(slot).toHaveAttribute("role", "dialog")
    expect(slot).toHaveAttribute("aria-modal", "false")
    expect(slot).toHaveAttribute("data-extension", "inbox")
    expect(slot.className).toContain("bg-transparent")
    expect(slot.className).toContain("border-0")
    expect(slot.className).toContain("overflow-visible")
    expect(slot.style.height).toBe("")
    expect(slot.style.maxHeight).not.toContain("35rem")
    expect(slot.style.maxHeight).toContain("var(--app-native-window-height, 100lvh) * 0.75")
    expect(slot.style.maxHeight).toContain("max(0px, calc(60px - var(--alook-keyboard-progress, 0px)))")
    expect(slot.style.getPropertyValue("--inbox-max-height")).toBe(slot.style.maxHeight)
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
    expect(renderer.getByTestId("inbox-content")).toBeInTheDocument()
    expect(renderer.queryByTestId("profile-content")).not.toBeInTheDocument()
    expect(renderer.queryByTestId(tid.daemonUpdateNotice)).not.toBeInTheDocument()
    expect(renderer.queryByRole("button", { name: "Dismiss Inbox" })).not.toBeInTheDocument()

    renderer.rerender(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", { "data-testid": "inbox-content" }, "Inbox content"),
      profile: createElement("div", { "data-testid": "profile-content" }),
      update: update(),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "popup",
    }))
    expect(slot.style.height).toBe("")
    expect(slot.style.maxHeight).toContain("50rem")
    expect(slot.style.maxHeight).toContain("--app-popup-user-bar-clearance")
    expect(slot.style.maxHeight).toContain("1rem")
    expect(slot.style.getPropertyValue("--app-popup-user-bar-clearance")).toBe(
      "max(0px, calc(60px - var(--app-popup-user-bar-covered, 0px)))",
    )

    renderer.rerender(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", { "data-testid": "inbox-content" }, "Inbox content"),
      profile: createElement("div", { "data-testid": "profile-content" }),
      update: update(),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "popup",
      userBarHeightCss: COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS,
    }))
    expect(slot.style.getPropertyValue("--app-popup-user-bar-clearance")).toBe(
      "max(0px, calc(52px - var(--app-popup-user-bar-covered, 0px)))",
    )
    expect(slot.style.getPropertyValue("--app-popup-user-bar-clearance")).not.toContain("3.75rem")
    expect(slot.style.getPropertyValue("--app-popup-user-bar-clearance")).not.toContain("60px")
  })

  it("expands mobile Inbox to full safe height when a text input is focused and restores resting cap on blur", async () => {
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", null,
        createElement("div", { "data-testid": "inbox-editor", contentEditable: true, tabIndex: 0 }),
        createElement("button", { type: "button", "data-testid": "inbox-other" }, "Other"),
      ),
      update: null,
      eligibleMachines: [],
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "slot",
    }))

    const slot = renderer.getByTestId(tid.userBarExtension)
    const editor = renderer.getByTestId("inbox-editor")
    const other = renderer.getByTestId("inbox-other")

    expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
    expect(slot.style.maxHeight).toContain("0.75")

    await act(async () => {
      editor.focus()
    })
    expect(slot).toHaveAttribute("data-inbox-keyboard-expanded", "true")
    expect(slot.style.maxHeight).not.toContain("0.75")
    expect(slot.style.maxHeight).toContain("var(--app-overlay-safe-height)")
    expect(slot.style.getPropertyValue("--inbox-max-height")).toBe(slot.style.maxHeight)

    await act(async () => {
      other.focus()
    })
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
    expect(slot.style.maxHeight).toContain("0.75")

    // Desktop popup must never enter mobile keyboard-expanded mode on focus.
    renderer.rerender(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", null,
        createElement("div", { "data-testid": "inbox-editor", contentEditable: true, tabIndex: 0 }),
      ),
      update: null,
      eligibleMachines: [],
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "popup",
    }))
    await act(async () => {
      renderer.getByTestId("inbox-editor").focus()
    })
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
    expect(slot.style.maxHeight).toContain("50rem")
  })

  it("syncs mobile Inbox expansion and in-flight height compensation to overlay-gpu open/close animations", async () => {
    const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit")
    const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 })
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          alookKeyboard: {
            postMessage: vi.fn(async () => ({
              mode: "overlay-gpu",
              targetInset: 0,
              viewportWidth: 400,
              durationMs: 0,
              easing: "cubic-bezier(0.32, 0.72, 0, 1)",
              phase: "settled",
              sequence: 0,
            })),
          },
        },
      },
    })
    document.documentElement.style.setProperty("--app-safe-area-bottom", "34px")

    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", null,
        createElement("div", { "data-testid": "inbox-editor", contentEditable: true, tabIndex: 0 }),
      ),
      update: null,
      eligibleMachines: [],
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "slot",
    }))

    try {
      const slot = renderer.getByTestId(tid.userBarExtension)
      await waitFor(() => expect(slot.style.maxHeight).toContain("--alook-kb-visual-progress"))

      // Focus before keyboardWillShow must not prematurely expand the card in overlay-gpu mode.
      await act(async () => {
        renderer.getByTestId("inbox-editor").focus()
      })
      expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
      expect(slot.style.maxHeight).toContain("0.75")

      // Keyboard open animating flips expanded immediately at t=0 and compensates in-flight inset.
      await act(async () => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 334,
            viewportWidth: 400,
            durationMs: 250,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "animating",
            sequence: 1,
          },
        }))
      })
      expect(slot).toHaveAttribute("data-inbox-keyboard-expanded", "true")
      expect(slot.style.maxHeight).not.toContain("0.75")
      expect(slot.style.maxHeight).toContain("var(--alook-kb-visual-progress, 0px) - var(--alook-kb-layout-progress, 0px)")
      expect(slot.style.getPropertyValue("--inbox-max-height")).toBe(slot.style.maxHeight)

      // Settle keeps expanded state without changing the expression.
      await act(async () => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 334,
            viewportWidth: 400,
            durationMs: 0,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "settled",
            sequence: 2,
          },
        }))
      })
      expect(slot).toHaveAttribute("data-inbox-keyboard-expanded", "true")

      // Keyboard close animating collapses expanded immediately at t=0 instead of staying expanded until settle.
      await act(async () => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 0,
            viewportWidth: 400,
            durationMs: 220,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "animating",
            sequence: 3,
          },
        }))
      })
      expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
      expect(slot.style.maxHeight).toContain("0.75")
    } finally {
      renderer.unmount()
      document.documentElement.style.removeProperty("--app-safe-area-bottom")
      if (originalWidth) Object.defineProperty(window, "innerWidth", originalWidth)
      if (originalWebkit) Object.defineProperty(window, "webkit", originalWebkit)
      else Reflect.deleteProperty(window, "webkit")
      if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it.each([
    [["machine-1"], "Update the connector on your machine to get the latest improvements."],
    [["machine-1", "machine-2"], "Update the connector on your machines to get the latest improvements."],
  ])("restores the exact initial Update copy for %d eligible Machines", (targetMachineIds, description) => {
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "update",
      update: update({ targetMachineIds }),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
    }))

    expect(renderer.getByText("Connector update available")).toBeInTheDocument()
    expect(renderer.getByText(description)).toBeInTheDocument()
    const action = renderer.getByTestId(tid.daemonUpdateAction)
    expect(action).toBeEnabled()
    expect(renderer.queryByRole("button", { name: "Dismiss Machine update" })).not.toBeInTheDocument()
  })

  it("keeps accepted machines in Updating until live eligibility clears", () => {
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "update",
      update: update({ phase: "updating", acceptedMachineIds: ["machine-1"] }),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
    }))

    expect(renderer.getByText("Updating connectors")).toBeInTheDocument()
    expect(renderer.getByText(/disappear once finished/)).toBeInTheDocument()
    expect(renderer.queryByTestId(tid.daemonUpdateAction)).not.toBeInTheDocument()
  })

  it("shows Updating and a failure-only Retry together after a partial dispatch", async () => {
    const onRequestUpdate = vi.fn()
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "update",
      update: update({
        phase: "retry",
        targetMachineIds: ["machine-1", "machine-2"],
        acceptedMachineIds: ["machine-1"],
        failedMachineIds: ["machine-2"],
      }),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate,
    }))

    expect(renderer.getByText("1 machine is updating. 1 update didn’t start.")).toBeInTheDocument()
    const action = renderer.getByTestId(tid.daemonUpdateAction)
    expect(action).toHaveTextContent("Retry")
    await act(async () => action.click())
    expect(onRequestUpdate).toHaveBeenCalledOnce()
  })

  it("dismisses on Escape, outside blank clicks, and blank User Bar clicks while leaving User Bar buttons atomic", async () => {
    const onDismiss = vi.fn()
    const onDismissOutside = vi.fn()
    const userBar = document.createElement("div")
    userBar.dataset.testid = tid.userBar
    const blankArea = document.createElement("div")
    userBar.appendChild(blankArea)
    const switchButton = document.createElement("button")
    userBar.appendChild(switchButton)
    document.body.appendChild(userBar)
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "profile",
      profile: createElement("div", null, "Profile"),
      update: update(),
      eligibleMachines: machines,
      onDismiss,
      onDismissOutside,
      onRequestUpdate: vi.fn(),
    }))

    await act(async () => switchButton.click())
    expect(onDismiss).not.toHaveBeenCalled()
    expect(onDismissOutside).not.toHaveBeenCalled()
    await act(async () => blankArea.click())
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onDismissOutside).not.toHaveBeenCalled()
    await act(async () => document.body.click())
    expect(onDismiss).toHaveBeenCalledTimes(2)
    expect(onDismissOutside).not.toHaveBeenCalled()
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(onDismiss).toHaveBeenCalledTimes(3)

    renderer.unmount()
    userBar.remove()
  })

  it("lets an outside control complete its click before dismissing", async () => {
    const order: string[] = []
    const outsideButton = document.createElement("button")
    outsideButton.addEventListener("click", () => order.push("outside action"))
    document.body.appendChild(outsideButton)
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "update",
      update: update(),
      eligibleMachines: machines,
      onDismiss: () => order.push("focus-return dismiss"),
      onDismissOutside: () => order.push("outside dismiss"),
      onRequestUpdate: vi.fn(),
    }))

    await act(async () => outsideButton.click())
    expect(order).toEqual(["outside action", "outside dismiss"])

    renderer.unmount()
    outsideButton.remove()
  })

  it("closes Inbox and swallows outside interactive clicks instead of activating controls underneath", async () => {
    const outsideAction = vi.fn()
    const onDismiss = vi.fn()
    const outsideButton = document.createElement("button")
    outsideButton.addEventListener("click", outsideAction)
    document.body.appendChild(outsideButton)
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("div", null, "Inbox content"),
      update: null,
      eligibleMachines: [],
      onDismiss,
      onRequestUpdate: vi.fn(),
    }))

    await act(async () => {
      outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
      outsideButton.click()
    })
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(outsideAction).not.toHaveBeenCalled()

    renderer.unmount()
    outsideButton.remove()
  })

  it("moves focus into the dialog only for an explicit open request", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    const onInitialFocus = vi.fn()
    const renderer = render(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("button", null, "Inbox action"),
      update: update(),
      eligibleMachines: machines,
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      focusOnOpen: true,
      onInitialFocus,
    }))

    const slot = renderer.getByTestId(tid.userBarExtension)
    expect(slot).toHaveAttribute("tabindex", "-1")
    expect(slot).toHaveFocus()
    expect(onInitialFocus).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    focus.mockRestore()
  })
})

it("assigns distinct fallback IDs to simultaneous standalone extension cards", () => {
  const props = { active: "profile" as const, update: null, eligibleMachines: [], onDismiss: vi.fn(), onRequestUpdate: vi.fn() }
  const view = render(createElement("div", null,
    createElement(UserBarExtensionSlot, { ...props, profile: createElement("button", null, "First") }),
    createElement(UserBarExtensionSlot, { ...props, profile: createElement("button", null, "Second") }),
  ))
  const cards = view.getAllByTestId(tid.userBarExtension)
  expect(cards).toHaveLength(2)
  expect(cards[0].id).not.toBe("")
  expect(cards[0].id).not.toBe(cards[1].id)
  expect(document.getElementById(cards[0].id)).toBe(cards[0])
  expect(document.getElementById(cards[1].id)).toBe(cards[1])
})

it("reclaims covered compact native-mobile UserBar clearance when legacy keyboard progress grows", () => {
  const view = render(createElement(UserBarExtensionSlot, {
    active: "inbox",
    inbox: createElement("div", null, "Inbox content"),
    update: null,
    eligibleMachines: [],
    onDismiss: vi.fn(),
    onRequestUpdate: vi.fn(),
    presentation: "slot",
    userBarHeightCss: "52px",
  }))
  const slot = view.getByTestId(tid.userBarExtension)
  expect(slot.style.maxHeight).toContain("max(0px, calc(52px - var(--alook-keyboard-progress, 0px)))")
})

it("sets data-inbox-keyboard-transitioning only while mobile keyboard expansion toggles and clears it afterward", () => {
  vi.useFakeTimers()
  try {
    const view = render(createElement(UserBarExtensionSlot, {
      active: "inbox",
      inbox: createElement("textarea", { "data-testid": "kb-input" }),
      update: null,
      eligibleMachines: [],
      onDismiss: vi.fn(),
      onRequestUpdate: vi.fn(),
      presentation: "slot",
    }))
    const slot = view.getByTestId(tid.userBarExtension)
    const input = view.getByTestId("kb-input")

    // At rest before keyboard opens, no keyboard transition attribute is active.
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-transitioning")

    // Focusing composer triggers keyboard expansion -> transition attribute active synchronously.
    act(() => {
      input.focus()
    })
    expect(slot).toHaveAttribute("data-inbox-keyboard-expanded", "true")
    expect(slot).toHaveAttribute("data-inbox-keyboard-transitioning", "true")

    // Once the keyboard duration elapses, the attribute clears so card switching stays instant.
    act(() => {
      vi.advanceTimersByTime(320)
    })
    expect(slot).toHaveAttribute("data-inbox-keyboard-expanded", "true")
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-transitioning")

    // Blurring composer triggers keyboard collapse -> transition attribute turns on briefly then clears.
    act(() => {
      input.blur()
    })
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-expanded")
    expect(slot).toHaveAttribute("data-inbox-keyboard-transitioning", "true")
    act(() => {
      vi.advanceTimersByTime(320)
    })
    expect(slot).not.toHaveAttribute("data-inbox-keyboard-transitioning")
  } finally {
    vi.useRealTimers()
  }
})
