import { createElement, startTransition, StrictMode, Suspense, useLayoutEffect, useRef, useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { UserBar, UserBarSkeleton } from "./user-bar"
import styles from "./user-bar.module.css"
import { UserBarExtensionDrawer } from "./user-bar-extension-drawer"
import { tid } from "@/lib/community/testids"
import type { UserBarExtensionKind } from "./user-bar-extension-state"
import { requestNativeBack } from "@/components/ui/native-back-layer"

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }))

vi.mock("../../community-avatar", () => ({
  Avatar: () => createElement("span", { "data-testid": "user-avatar" }),
}))

function renderBar() {
  const order: string[] = []
  const onInboxOpenChange = vi.fn(() => order.push("close"))
  const onOpenProfile = vi.fn(() => order.push("profile"))
  const onEditProfile = vi.fn(() => order.push("settings"))
  render(createElement(UserBar, {
    breakpoint: "mobile",
    user: { id: "u1", name: "User", avatar: "U" },
    onOpenProfile,
    onEditProfile,
    inbox: createElement("span", null, "Inbox content"),
    hasUnread: false,
    inboxOpen: true,
    onInboxOpenChange,
  }))
  return { order, onInboxOpenChange, onOpenProfile, onEditProfile }
}

describe("UserBar native mobile spacing", () => {
  it.each([
    { name: "native iPhone", native: true, ua: "iPhone", breakpoint: "mobile", compact: true },
    { name: "native Android", native: true, ua: "Android", breakpoint: "mobile", compact: true },
    { name: "mobile browser", native: false, ua: "iPhone", breakpoint: "mobile", compact: false },
    { name: "narrow desktop Tauri", native: true, ua: "Macintosh", breakpoint: "mobile", compact: false },
    { name: "wide native iPhone", native: true, ua: "iPhone", breakpoint: "desktop", compact: true },
  ] as const)("keeps live/loading padding aligned on $name", ({ native, ua, breakpoint, compact }) => {
    const bridge = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua)
    if (native) Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    else Reflect.deleteProperty(window, "__TAURI__")
    try {
      const view = render(createElement("div", null,
        createElement(UserBar, { breakpoint, user: { id: "u1", name: "User", avatar: "U" }, hasUnread: false }),
        createElement(UserBarSkeleton),
      ))
      for (const id of [tid.userBar, tid.initialUserBarPending]) {
        expect(view.getByTestId(id).style.paddingBottom).toBe(compact ? "0.25rem" : "")
      }
    } finally {
      userAgent.mockRestore()
      if (bridge) Object.defineProperty(window, "__TAURI__", bridge)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })
})

describe("UserBar Inbox switching", () => {
  it.each([
    ["collapsedBadge", "Open machine update"],
    ["updating", "Machine update in progress"],
    ["retry", "Retry machine update"],
  ] as const)("opens the %s badge once without dispatching an update", async (phase, label) => {
    const open = vi.fn()
    const request = vi.fn()
    const user = setupUser()
    render(createElement(UserBar, {
      breakpoint: "mobile",
      user: { id: "u1", name: "User", avatar: "U", runningBotCount: 2 },
      hasUnread: true,
      unreadCount: 3,
      extension: {
        active: "none", inbox: null, profile: null, update: null,
        updateBadgePhase: phase, eligibleMachines: [],
        onOpenUpdate: open, onRequestUpdate: request, onDismiss: vi.fn(),
      },
    }))
    const badge = screen.getByRole("button", { name: label })
    badge.focus()
    await user.keyboard("{Enter}")
    expect(open).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Open profile. 2 running bots." })).toBeInTheDocument()
    expect(screen.getByTestId(tid.userBarRunningBotsRing)).toBeInTheDocument()
  })

  it("dismisses the real mobile extension once through native Back", async () => {
    const dismissed = vi.fn()
    function Harness() {
      const [active, setActive] = useState<UserBarExtensionKind>("inbox")
      const inbox = createElement("button", null, "Inbox item")
      return createElement(UserBar, {
        breakpoint: "mobile", user: { id: "u1", name: "User", avatar: "U" },
        hasUnread: false, inboxOpen: active === "inbox",
        extension: { active, inbox, profile: null, update: null, updateBadgePhase: null, eligibleMachines: [],
          onOpenUpdate: vi.fn(), onRequestUpdate: vi.fn(), onDismiss: () => { dismissed(); setActive("none") },
        },
      })
    }
    render(createElement(Harness))
    act(() => { expect(requestNativeBack(document)).toBe("requested") })
    expect(dismissed).toHaveBeenCalledOnce()
  })

  it("keeps committed mobile extension switching outside render-phase updates", async () => {
    const errors = vi.spyOn(console, "error")
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    function Harness() {
      const [active, setActive] = useState<UserBarExtensionKind>("none")
      const inbox = createElement("button", null, "Inbox item")
      return createElement(UserBar, {
        breakpoint: "mobile",
        user: { id: "u1", name: "User", avatar: "U" },
        inbox,
        hasUnread: false,
        inboxOpen: active === "inbox",
        onInboxOpenChange: (open) => setActive(open ? "inbox" : "none"),
        onOpenProfile: () => setActive(active === "profile" ? "none" : "profile"),
        extension: {
          active,
          inbox,
          profile: createElement("button", null, "Edit status"),
          update: null,
          updateBadgePhase: null,
          eligibleMachines: [],
          onOpenUpdate: vi.fn(),
          onRequestUpdate: vi.fn(),
          onDismiss: () => setActive("none"),
        },
      })
    }
    try {
      const user = setupUser()
      render(createElement(StrictMode, null, createElement(Harness)))
      const trigger = screen.getByTestId(tid.inboxTrigger)
      await user.click(trigger)
      expect(trigger).toHaveAttribute("aria-expanded", "true")
      expect(screen.getByRole("dialog", { name: "Inbox" })).toBeVisible()
      const dialog = screen.getByRole("dialog", { name: "Inbox" })
      await waitFor(() => expect(dialog).toHaveFocus())
      const panelFocusCalls = focus.mock.calls.filter((_, index) => focus.mock.contexts[index] === dialog)
      expect(panelFocusCalls.length).toBeGreaterThan(0)
      for (const args of panelFocusCalls) expect(args).toEqual([{ preventScroll: true }])
      await user.click(screen.getByRole("button", { name: "User", exact: true }))
      expect(screen.queryByRole("dialog", { name: "Inbox" })).not.toBeInTheDocument()
      expect(screen.queryByRole("dialog", { name: "Your profile" })).not.toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "User", exact: true }))
      const profileDialog = screen.getByRole("dialog", { name: "Your profile" })
      expect(profileDialog).toBeVisible()
      await waitFor(() => expect(profileDialog).toHaveFocus())
      await user.click(trigger)
      const reopenedInbox = screen.getByRole("dialog", { name: "Inbox" })
      expect(reopenedInbox).toBeVisible()
      expect(reopenedInbox).toBe(profileDialog)
      await waitFor(() => expect(reopenedInbox).toHaveFocus())
      const allPanelFocusCalls = focus.mock.calls.filter((_, index) => focus.mock.contexts[index] === profileDialog)
      expect(allPanelFocusCalls.length).toBeGreaterThanOrEqual(2)
      for (const args of allPanelFocusCalls) expect(args).toEqual([{ preventScroll: true }])
      await user.click(trigger)
      expect(trigger).toHaveAttribute("aria-expanded", "false")
      expect(screen.queryByRole("dialog", { name: "Inbox" })).not.toBeInTheDocument()
      expect(errors.mock.calls.filter((args) => args.some((arg) => (
        typeof arg === "string" && /Cannot update a component|while rendering a different component/.test(arg)
      )))).toEqual([])
    } finally {
      focus.mockRestore()
      errors.mockRestore()
    }
  })

  it("keeps only committed content when a suspended extension render is abandoned", async () => {
    const pending = new Promise<void>(() => {})
    const renders = vi.fn()
    const commits = vi.fn()
    function Content({ label, interactive }: { label: string; interactive?: boolean }) {
      const ref = useRef<HTMLButtonElement>(null)
      useLayoutEffect(() => {
        commits(label, interactive, ref.current?.disabled, ref.current?.closest(".community-user-bar-drawer")?.hasAttribute("inert"))
      }, [label, interactive])
      renders(label, interactive)
      if (label === "Uncommitted") throw pending
      return createElement("button", { ref, disabled: !interactive }, label)
    }
    function Harness() {
      const [label, setLabel] = useState<string | null>("First content")
      return createElement("div", null,
        createElement("button", { onClick: () => setLabel("Committed") }, "Use latest content"),
        createElement("button", {
          onClick: () => startTransition(() => setLabel("Uncommitted")),
        }, "Start pending content"),
        createElement("button", { onClick: () => setLabel(null) }, "Close drawer"),
        createElement(Suspense, { fallback: createElement("span", null, "Pending") },
          createElement(UserBarExtensionDrawer, { onDismiss: () => setLabel(null) },
            label === null ? null : createElement(Content, { label }),
          ),
        ),
      )
    }
    const renderer = render(createElement(StrictMode, null, createElement(Harness)))
    expect(renderer.getByRole("button", { name: "First content" })).toBeEnabled()
    await act(async () => renderer.getByRole("button", { name: "Use latest content" }).click())
    expect(renderer.getByRole("button", { name: "Committed" })).toBeEnabled()
    expect(renderer.queryByRole("button", { name: "First content" })).not.toBeInTheDocument()
    await act(async () => renderer.getByRole("button", { name: "Start pending content" }).click())
    expect(renders).toHaveBeenCalledWith("Uncommitted", true)
    expect(renderer.getByRole("button", { name: "Committed" })).toBeVisible()
    expect(renderer.queryByText("Pending")).not.toBeInTheDocument()
    renders.mockClear()
    await act(async () => renderer.getByRole("button", { name: "Close drawer" }).click())
    expect(renders).toHaveBeenCalledWith("Committed", false)
    expect(renders).not.toHaveBeenCalledWith("Uncommitted", false)
    expect(commits).toHaveBeenCalledWith("Committed", false, true, true)
    expect(commits.mock.calls.some(([label]) => label === "Uncommitted")).toBe(false)
    expect(renderer.queryByText("Pending")).not.toBeInTheDocument()
    expect(renderer.queryByRole("button", { name: "Committed" })).not.toBeInTheDocument()
  })

  it.each(["mobile", "desktop"] as const)("cancels the pending %s opening on the second actual trigger click", async (breakpoint) => {
    const changes = vi.fn()
    function Harness() {
      const [opening, setOpening] = useState(false)
      return createElement(UserBar, {
        breakpoint,
        user: { id: "u1", name: "User", avatar: "U" },
        inbox: createElement("span", null, "Inbox content"),
        hasUnread: false,
        inboxOpen: false,
        inboxOpening: opening,
        onInboxOpenChange: (open) => { changes(open); setOpening(open) },
      })
    }
    const user = setupUser()
    render(createElement(Harness))
    const trigger = screen.getByTestId(tid.inboxTrigger)
    await user.click(trigger)
    expect(trigger).toHaveAttribute("aria-busy", "true")
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    await user.click(trigger)
    expect(trigger).not.toHaveAttribute("aria-busy")
    expect(changes.mock.calls).toEqual([[true], [false]])
    expect(screen.queryByRole("dialog", { name: "Inbox" })).not.toBeInTheDocument()
  })

  it.each(["mobile", "desktop"] as const)("renders the real %s extension through its intended motion surface", (breakpoint) => {
    const inbox = createElement("button", null, "Inbox item")
    const renderer = render(createElement(UserBar, {
      breakpoint,
      user: { id: "u1", name: "User", avatar: "U" },
      inbox,
      hasUnread: false,
      inboxOpen: true,
      extension: {
        active: "inbox",
        inbox,
        profile: null,
        update: null,
        updateBadgePhase: null,
        eligibleMachines: [],
        onOpenUpdate: vi.fn(),
        onRequestUpdate: vi.fn(),
        onDismiss: vi.fn(),
      },
    }))
    const dialog = renderer.getByRole("dialog", { name: "Inbox" })
    expect(renderer.getAllByRole("button", { name: "Inbox item" })).toHaveLength(1)
    if (breakpoint === "mobile") {
      expect(dialog.closest(".community-user-bar-drawer")).not.toBeNull()
      expect(dialog.closest(`[data-testid="${tid.userBar}"]`)).not.toBeNull()
      expect(dialog.className).not.toContain("fade-in")
    } else {
      expect(dialog.closest(".community-user-bar-drawer")).toBeNull()
      expect(dialog.closest(`[data-testid="${tid.userBar}"]`)).toBeNull()
      const popover = dialog.closest('[data-alook-userbar-popover]')
      expect(popover).not.toBeNull()
      expect(dialog.closest('[data-slot="popover-content"]')).not.toBeNull()
      expect(dialog).toHaveAttribute("data-presentation", "popup")
      expect(renderer.getByTestId(tid.userBar).querySelector('[data-slot="community-user-bar-base"]')).toHaveClass("rounded-xl")
      expect(dialog.className).not.toContain("fade-in")
      const cardWrap = dialog.closest('[data-alook-userbar-card]')
      const backdrop = popover?.querySelector(':scope > [data-slot="inbox-backdrop"]')
      expect(cardWrap).not.toBeNull()
      expect(backdrop).not.toBeNull()
      expect(cardWrap?.contains(backdrop ?? null)).toBe(false)
    }
  })

  it.each([false, true])("switches desktop pop-ups and restores focus with hidden name=%s", async (hideName) => {
    function Harness() {
      const [active, setActive] = useState<UserBarExtensionKind>("none")
      const inbox = createElement("button", null, "Inbox item")
      return createElement("div", null,
        createElement("button", null, "Outside"),
        createElement(UserBar, {
          breakpoint: "desktop",
          user: { id: "u1", name: "User", avatar: "U" },
          inbox,
          hasUnread: false,
          inboxOpen: active === "inbox",
          onInboxOpenChange: (open) => setActive(open ? "inbox" : "none"),
          onOpenProfile: () => setActive(active === "profile" ? "none" : "profile"),
          extension: {
            active,
            inbox,
            profile: createElement("button", null, "Edit status"),
            update: null,
            updateBadgePhase: null,
            eligibleMachines: [],
            onOpenUpdate: vi.fn(),
            onRequestUpdate: vi.fn(),
            onDismiss: () => setActive("none"),
          },
        }),
      )
    }
    const user = setupUser()
    render(createElement(Harness))
    const trigger = screen.getByTestId(tid.inboxTrigger)
    await user.click(trigger)
    expect(screen.getByRole("dialog", { name: "Inbox" })).toHaveFocus()
    await user.click(screen.getByRole("button", { name: "User", exact: true }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "User", exact: true }))
    expect(screen.getByRole("dialog", { name: "Your profile" })).toHaveFocus()
    const nameTrigger = screen.getByRole("button", { name: "User", exact: true })
    if (hideName) nameTrigger.style.display = "none"
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    const expectedFocus = hideName ? screen.getByRole("button", { name: "Open profile", exact: true }) : nameTrigger
    await vi.waitFor(() => expect(expectedFocus).toHaveFocus())
    await user.click(trigger)
    await user.click(screen.getByRole("button", { name: "Outside" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await user.click(trigger)
    await user.click(trigger)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it.each(["mobile", "desktop"] as const)("dismisses any open %s extension slot on avatar, username, or blank User Bar click before opening profile", async (breakpoint) => {
    const updateState = {
      phase: "expanded" as const,
      targetMachineIds: ["m1"],
      acceptedMachineIds: [],
      failedMachineIds: [],
      pendingMachineIds: [],
    }
    const openProfileSpy = vi.fn()
    const openUpdateSpy = vi.fn()
    const editProfileSpy = vi.fn()
    function Harness({ initial }: { initial: UserBarExtensionKind }) {
      const [active, setActive] = useState<UserBarExtensionKind>(initial)
      const inbox = createElement("button", null, "Inbox item")
      return createElement(UserBar, {
        breakpoint,
        user: { id: "u1", name: "User", avatar: "U" },
        inbox,
        hasUnread: false,
        inboxOpen: active === "inbox",
        onInboxOpenChange: (open) => setActive(open ? "inbox" : "none"),
        onOpenProfile: (...args) => {
          openProfileSpy(...args)
          setActive("profile")
        },
        onEditProfile: editProfileSpy,
        extension: {
          active,
          inbox,
          profile: createElement("button", null, "Edit status"),
          update: updateState,
          updateBadgePhase: active === "update" ? null : "collapsedBadge",
          eligibleMachines: [],
          onOpenUpdate: () => {
            openUpdateSpy()
            setActive("update")
          },
          onRequestUpdate: vi.fn(),
          onDismiss: () => setActive("none"),
        },
      })
    }

    const user = setupUser()
    for (const initial of ["inbox", "profile", "update"] as const) {
      for (const targetKind of ["avatar", "name", "blank"] as const) {
        openProfileSpy.mockClear()
        const view = render(createElement(Harness, { initial }))
        expect(screen.getByRole("dialog")).toBeInTheDocument()
        const clickTarget = targetKind === "avatar"
          ? screen.getByRole("button", { name: "Open profile", exact: true })
          : targetKind === "name"
            ? screen.getByRole("button", { name: "User", exact: true })
            : screen.getByTestId(tid.userBar).querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')!
        await user.click(clickTarget)
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
        expect(openProfileSpy).not.toHaveBeenCalled()

        if (targetKind !== "blank") {
          await user.click(clickTarget)
          expect(screen.getByRole("dialog", { name: "Your profile" })).toBeInTheDocument()
          expect(openProfileSpy).toHaveBeenCalledOnce()
        }
        view.unmount()
      }
    }

    openUpdateSpy.mockClear()
    editProfileSpy.mockClear()
    const view = render(createElement(Harness, { initial: "inbox" }))
    await user.click(screen.getByTestId(tid.daemonUpdateBadge))
    expect(openUpdateSpy).toHaveBeenCalledOnce()
    expect(screen.getByRole("dialog", { name: "Machine update" })).toBeInTheDocument()
    await user.click(screen.getByTestId(tid.userSettingsOpen))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(editProfileSpy).toHaveBeenCalledOnce()
    view.unmount()
  })

  it.each(["mobile", "desktop"] as const)("cancels pending %s inboxOpening on avatar, username, or blank User Bar click without opening profile", async (breakpoint) => {
    const user = setupUser()
    for (const targetKind of ["avatar", "name", "blank"] as const) {
      const onInboxOpenChange = vi.fn()
      const onOpenProfile = vi.fn()
      const view = render(createElement(UserBar, {
        breakpoint,
        user: { id: "u1", name: "User", avatar: "U" },
        inbox: createElement("span", null, "Inbox content"),
        hasUnread: false,
        inboxOpen: false,
        inboxOpening: true,
        onInboxOpenChange,
        onOpenProfile,
      }))
      const clickTarget = targetKind === "avatar"
        ? screen.getByRole("button", { name: "Open profile", exact: true })
        : targetKind === "name"
          ? screen.getByRole("button", { name: "User", exact: true })
          : screen.getByTestId(tid.userBar).querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')!
      await user.click(clickTarget)
      expect(onInboxOpenChange).toHaveBeenCalledExactlyOnceWith(false)
      expect(onOpenProfile).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it.each(["avatar", "name"])("dismisses open Inbox without opening profile on %s click", async (kind) => {
    const user = setupUser()
    const { order, onInboxOpenChange, onOpenProfile } = renderBar()
    const avatarButton = screen.getByTestId("user-avatar").closest("button")
    const button = kind === "avatar"
      ? avatarButton
      : screen.getByRole("button", { name: "User" })
    expect(button).not.toBeNull()

    await user.click(button!)

    expect(order).toEqual(["close"])
    expect(onInboxOpenChange).toHaveBeenCalledOnce()
    expect(onOpenProfile).not.toHaveBeenCalled()
  })

  it("closes before Settings exactly once", async () => {
    const user = setupUser()
    const { order, onInboxOpenChange, onEditProfile } = renderBar()

    await user.click(screen.getByTestId(tid.userSettingsOpen))

    expect(order).toEqual(["close", "settings"])
    expect(onInboxOpenChange).toHaveBeenCalledOnce()
    expect(onEditProfile).toHaveBeenCalledOnce()
  })

  it("renders the inbox trigger with the unread button variant only when closed with unread items", () => {
    const view = render(createElement(UserBar, {
      user: { name: "User", avatar: "U", status: "online" },
      inbox: createElement("div", null, "Inbox content"),
      unreadCount: 3,
      inboxOpen: false,
      onInboxOpenChange: vi.fn(),
    }))
    const trigger = screen.getByTestId(tid.inboxTrigger)
    expect(trigger).toHaveAttribute("data-variant", "unread")

    view.rerender(createElement(UserBar, {
      user: { name: "User", avatar: "U", status: "online" },
      inbox: createElement("div", null, "Inbox content"),
      unreadCount: 3,
      inboxOpen: true,
      onInboxOpenChange: vi.fn(),
    }))
    expect(trigger).toHaveAttribute("data-variant", "ghost")

    view.rerender(createElement(UserBar, {
      user: { name: "User", avatar: "U", status: "online" },
      inbox: createElement("div", null, "Inbox content"),
      unreadCount: 0,
      inboxOpen: false,
      onInboxOpenChange: vi.fn(),
    }))
    expect(trigger).toHaveAttribute("data-variant", "ghost")
  })

  it.each(["mobile", "desktop"] as const)(
    "keeps fixed avatar-to-name gap and compact avatar layout box on %s UserBar and UserBarSkeleton",
    async (breakpoint) => {
      const onOpenProfile = vi.fn()
      const user = setupUser()
      const view = render(createElement("div", null,
        createElement(UserBar, {
          breakpoint,
          user: { id: "u1", name: "Alice", avatar: "A" },
          inbox: createElement("div", null, "Inbox content"),
          hasUnread: false,
          onOpenProfile,
        }),
        createElement(UserBarSkeleton),
      ))

      const liveRow = view.getByTestId(tid.userBar).querySelector('[data-slot="community-user-bar-base"] > div')!
      const skeletonRow = view.getByTestId(tid.initialUserBarPending).firstElementChild!.firstElementChild!
      for (const row of [liveRow, skeletonRow]) {
        expect(row.className).toContain("gap-2")
        expect(row.className).not.toContain("sm:@max-[224px]/user-bar:gap-1")
      }

      const avatarButton = view.getByRole("button", { name: "Open profile", exact: true })
      const settingsButton = view.getByTestId(tid.userSettingsOpen)
      const inboxButton = view.getByTestId(tid.inboxTrigger)
      expect(avatarButton).toHaveClass(styles.target)
      expect(avatarButton).not.toHaveClass(styles.actionTarget)
      expect(settingsButton).toHaveClass(styles.target, styles.actionTarget)
      expect(inboxButton).toHaveClass(styles.target, styles.actionTarget)

      await user.click(avatarButton)
      expect(onOpenProfile).toHaveBeenCalledOnce()
    },
  )

  it.each([
    { name: "standard mobile UserBar", native: false, ua: "iPhone", expectedHeight: "60px" },
    { name: "compact native mobile UserBar", native: true, ua: "iPhone", expectedHeight: "52px" },
  ] as const)("offsets the mobile extension drawer only by keyboard progress above $name", ({ native, ua, expectedHeight }) => {
    const bridge = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua)
    if (native) Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    else Reflect.deleteProperty(window, "__TAURI__")
    try {
      const inbox = createElement("button", null, "Inbox item")
      const view = render(createElement(UserBar, {
        breakpoint: "mobile",
        user: { id: "u1", name: "User", avatar: "U" },
        inbox,
        hasUnread: false,
        inboxOpen: true,
        extension: {
          active: "inbox",
          inbox,
          profile: null,
          update: null,
          updateBadgePhase: null,
          eligibleMachines: [],
          onOpenUpdate: vi.fn(),
          onRequestUpdate: vi.fn(),
          onDismiss: vi.fn(),
        },
      }))
      const drawer = view.container.querySelector<HTMLElement>('[data-slot="user-bar-swipe"]')!
      const slot = view.getByTestId(tid.userBarExtension)
      expect(drawer.style.marginBottom).toBe(`max(0px, calc(var(--alook-keyboard-progress, 0px) - ${expectedHeight}))`)
      expect(slot.style.maxHeight).toContain(`max(0px, calc(${expectedHeight} - var(--alook-keyboard-progress, 0px)))`)
    } finally {
      userAgent.mockRestore()
      if (bridge) Object.defineProperty(window, "__TAURI__", bridge)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("shows the Inbox hover tooltip only while Inbox is closed", async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("hover: hover"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    try {
      const user = setupUser()
      const inbox = createElement("span", null, "Inbox content")
      const makeProps = (inboxOpen: boolean) => ({
        breakpoint: "desktop" as const,
        user: { id: "u1", name: "User", avatar: "U" },
        inbox,
        hasUnread: false,
        inboxOpen,
      })
      const view = render(createElement(UserBar, makeProps(false)))
      const trigger = view.getByTestId(tid.inboxTrigger)

      await user.hover(trigger)
      await waitFor(() => {
        expect(screen.getByText("Inbox")).toBeInTheDocument()
      })

      view.rerender(createElement(UserBar, makeProps(true)))
      await waitFor(() => {
        expect(screen.queryByText("Inbox")).toBeNull()
      })
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it("syncs desktop popup user-bar clearance to the unified 96px dock height when inboxBar is mounted", () => {
    const InboxBarStub = ({ ariaControls }: { ariaControls?: string; onRequestFocus?: () => void }) => createElement(
      "button",
      { type: "button", "data-testid": tid.inboxTrigger, "aria-controls": ariaControls },
      "Inbox",
    )
    const view = render(createElement(UserBar, {
      breakpoint: "desktop",
      user: { id: "u1", name: "User", avatar: "U" },
      inboxBar: createElement(InboxBarStub),
      hasUnread: false,
      inboxOpen: true,
      extension: {
        active: "inbox",
        inbox: createElement("div", null, "Inbox panel"),
        profile: null,
        update: null,
        updateBadgePhase: null,
        eligibleMachines: [],
        onOpenUpdate: vi.fn(),
        onRequestUpdate: vi.fn(),
        onDismiss: vi.fn(),
      },
    }))

    const slot = screen.getByTestId(tid.userBarExtension)
    expect(slot).toHaveAttribute("data-presentation", "popup")
    expect(slot.style.getPropertyValue("--app-popup-user-bar-clearance")).toBe(
      "max(0px, calc(96px - var(--app-popup-user-bar-covered, 0px)))",
    )
    expect(slot.style.maxHeight).toContain("--app-popup-user-bar-clearance")
    view.unmount()
  })

  it("prefetches the Inbox popover chunk on pointer enter and focus of the Inbox trigger", async () => {
    const onInboxPrefetch = vi.fn()
    const user = setupUser()
    const view = render(createElement(UserBar, {
      breakpoint: "desktop",
      user: { id: "u1", name: "User", avatar: "U" },
      inbox: true,
      hasUnread: false,
      inboxOpen: false,
      onInboxPrefetch,
    }))
    const trigger = view.getByTestId(tid.inboxTrigger)

    await user.hover(trigger)
    expect(onInboxPrefetch).toHaveBeenCalledTimes(1)

    act(() => { trigger.focus() })
    expect(onInboxPrefetch).toHaveBeenCalledTimes(2)
  })

  it.each(["profile", "update"] as const)(
    "collapses the mobile Inbox dock strip while %s extension is open and keeps UserBar base intact",
    (activeExtension) => {
      const makeExtension = (active: "none" | "inbox" | "profile" | "update") => ({
        active,
        inbox: createElement("div", null, "Inbox content"),
        profile: createElement("div", null, "Profile content"),
        update: {
          phase: "expanded" as const,
          latestVersion: "0.2.0",
          targetMachineIds: ["m1"],
          acceptedMachineIds: [],
          pendingMachineIds: [],
          failedMachineIds: [],
          offlineMachineIds: [],
        },
        updateBadgePhase: "available" as const,
        eligibleMachines: [{ id: "m1", displayName: "MacBook", daemonVersion: "0.1.9" }],
        onOpenUpdate: vi.fn(),
        onRequestUpdate: vi.fn(),
        onDismiss: vi.fn(),
      })

      const InboxBarStub = () => createElement("div", null, "Inbox bar")
      const view = render(createElement(UserBar, {
        breakpoint: "mobile",
        user: { id: "u1", name: "User", avatar: "U" },
        inboxBar: createElement(InboxBarStub),
        inbox: createElement("div", null, "Inbox content"),
        hasUnread: true,
        inboxOpen: false,
        extension: makeExtension(activeExtension),
      }))

      const dock = view.getByTestId(tid.userBar)
      const base = dock.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')!
      const inboxCollapse = dock.querySelector<HTMLElement>('[data-slot="community-inbox-bar-collapse"]')!
      expect(base).toHaveAttribute("data-extension-joined", "true")
      expect(inboxCollapse).toHaveAttribute("data-collapsed", "true")
      expect(inboxCollapse).toHaveAttribute("aria-hidden", "true")
      expect(inboxCollapse.hasAttribute("inert")).toBe(true)

      view.rerender(createElement(UserBar, {
        breakpoint: "mobile",
        user: { id: "u1", name: "User", avatar: "U" },
        inboxBar: createElement(InboxBarStub),
        inbox: createElement("div", null, "Inbox content"),
        hasUnread: true,
        inboxOpen: true,
        extension: makeExtension("inbox"),
      }))
      expect(base).not.toHaveAttribute("data-extension-joined")
      expect(inboxCollapse).not.toHaveAttribute("data-collapsed")
      expect(inboxCollapse).not.toHaveAttribute("aria-hidden")
      expect(inboxCollapse.hasAttribute("inert")).toBe(false)

      view.rerender(createElement(UserBar, {
        breakpoint: "desktop",
        user: { id: "u1", name: "User", avatar: "U" },
        inboxBar: createElement(InboxBarStub),
        inbox: createElement("div", null, "Inbox content"),
        hasUnread: true,
        inboxOpen: false,
        extension: makeExtension(activeExtension),
      }))
      expect(dock.querySelector('[data-slot="community-inbox-bar-collapse"]')).toBeNull()
    },
  )
})
