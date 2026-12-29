import botListViewSource from "./bot-list-view.tsx?raw"
import botListOverlaysSource from "./bot-list-overlays.tsx?raw"
import createBotSheetSource from "./create-bot-sheet.tsx?raw"
import botRoleTemplatesSource from "@/lib/community/bots/bot-role-templates.ts?raw"
import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CommunityMachineSummary } from "@alook/shared"
import { BOT_TEMPLATES, getBotTemplateById } from "@alook/shared/bot-templates"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { makeBotListController } from "@/test/bot-list-fixtures"
import { BOT_ROLE_UI_META, loadBotTemplateMemoryMd } from "@/lib/community/bots/bot-role-templates"
import { BotRemoteMachinesField } from "./bot-form-fields"
import { renderBotListView } from "./bot-list-view"
import type { BotListOverlaySlots } from "./bot-list-types"

const mocks = vi.hoisted(() => ({
  useMachines: vi.fn(),
  createMutateAsync: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  isMobile: false,
  hoverCapable: true,
}))

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.isMobile }))
vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => mocks.hoverCapable }))
vi.mock("@/hooks/community/use-machines", () => ({ useMachines: () => mocks.useMachines() }))
vi.mock("@/hooks/community/use-bots", () => ({
  useCreateBot: () => ({ mutateAsync: mocks.createMutateAsync, isPending: false }),
  useUploadBotAvatar: () => ({ mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock("@/lib/analytics-foundation", () => ({ trackAnalyticsEvent: mocks.trackAnalyticsEvent }))
vi.mock("@/components/avatar/generated-avatar", () => ({ GeneratedAvatar: () => <span /> }))
vi.mock("@/components/brand/provider-logo", () => ({ ProviderLogo: () => <span /> }))
vi.mock("./model-field", () => ({ ModelField: () => <div data-mock="model-field" /> }))
vi.mock("./reasoning-effort-field", () => ({
  ReasoningEffortField: () => <div data-mock="reasoning-effort" />,
}))
vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({
    children,
    footer,
  }: {
    children?: React.ReactNode
    footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
  }) => (
    <div data-mock="sheet">
      {children}
      {typeof footer === "function" ? footer(vi.fn()) : footer}
    </div>
  ),
}))

import { BotRolesDialog } from "./bot-roles-dialog"
import { CreateBotSheet } from "./create-bot-sheet"

function makeMachine(over: Partial<CommunityMachineSummary> = {}): CommunityMachineSummary {
  return {
    id: "m-online",
    hostname: "host.local",
    displayName: "Primary Mac",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.3",
    daemonVersion: "26.12.2804",
    lastSeenAt: "2026-12-29T08:00:00Z",
    status: "online",
    availableRuntimes: [{ id: "claude", status: "healthy" }],
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-29T08:00:00Z",
    ...over,
  }
}

const EMPTY_OVERLAYS: BotListOverlaySlots = {
  billing: <span />,
  create: <span />,
  roles: null,
  help: <span />,
  edit: <span />,
  memberships: null,
  webhooks: null,
  activity: <span />,
  bug: null,
  deleteDialog: <span />,
  resetDialog: <span />,
  resetMachineDialog: <span />,
}

function dispatchOrientation(beta: number, gamma: number) {
  const evt = new Event("deviceorientation") as DeviceOrientationEvent
  Object.defineProperty(evt, "beta", { value: beta })
  Object.defineProperty(evt, "gamma", { value: gamma })
  window.dispatchEvent(evt)
}

describe("Bot templates SSOT & boot-chunk isolation", () => {
  it("keeps UI metadata 1:1 with @alook/shared/bot-templates and avoids static runtime imports", async () => {
    expect(BOT_ROLE_UI_META.map((item) => ({ id: item.id, role: item.role }))).toEqual(
      BOT_TEMPLATES.map((template) => ({ id: template.id, role: template.role })),
    )
    expect(await loadBotTemplateMemoryMd("design-frontend")).toBe(
      getBotTemplateById("design-frontend")?.memoryMd,
    )

    const staticRuntimeImportRe =
      /import\s+(?!type\b)[\s\S]*?from\s+["']@alook\/shared\/bot-templates["']/
    for (const [label, source] of [
      ["bot-list-view.tsx", botListViewSource],
      ["bot-list-overlays.tsx", botListOverlaysSource],
      ["create-bot-sheet.tsx", createBotSheetSource],
      ["bot-role-templates.ts", botRoleTemplatesSource],
    ] as const) {
      expect(source, `${label} must not statically import @alook/shared/bot-templates`).not.toMatch(
        staticRuntimeImportRe,
      )
    }
    expect(botRoleTemplatesSource).toContain('import("@alook/shared/bot-templates")')
    expect(botRoleTemplatesSource).not.toContain("## First-Run Checklist")
  })
})

describe("Empty-bot Browse bot roles trigger", () => {
  it("shows Browse bot roles beside Create a bot when machines exist and calls openBrowseRoles", () => {
    const openBrowseRoles = vi.fn()
    const state = makeBotListController({ bots: [], machines: [makeMachine()], openBrowseRoles })
    const view = render(renderBotListView({}, state, EMPTY_OVERLAYS))
    fireEvent.click(view.getByRole("button", { name: "Browse bot roles" }))
    expect(openBrowseRoles).toHaveBeenCalledOnce()
    view.unmount()
  })

  it("hides Browse bot roles when no machine is connected", () => {
    const state = makeBotListController({ bots: [], machines: [], openBrowseRoles: vi.fn() })
    const view = render(renderBotListView({}, state, EMPTY_OVERLAYS))
    expect(view.queryByRole("button", { name: "Browse bot roles" })).toBeNull()
    view.unmount()
  })
})

describe("BotRolesDialog interactions", () => {
  it("cycles all 5 roles via keyboard, arrows, dots, and side cards, then picks role or starts blank", () => {
    const onPickRole = vi.fn()
    const onStartBlank = vi.fn()
    const view = render(
      <BotRolesDialog
        open
        onOpenChange={vi.fn()}
        onPickRole={onPickRole}
        onStartBlank={onStartBlank}
        hasOnlineMachine
      />,
    )

    const activeBadge = () =>
      document.querySelector('[data-slot="bot-roles-active-badge"]')?.textContent ?? ""
    expect(activeBadge()).toContain("Design & Frontend")

    const dialog = document.querySelector('[data-testid="bot-roles-dialog"]')!
    fireEvent.keyDown(dialog, { key: "ArrowRight" })
    expect(activeBadge()).toContain("Architect & Backend")
    fireEvent.keyDown(dialog, { key: "ArrowLeft" })
    expect(activeBadge()).toContain("Design & Frontend")

    fireEvent.click(view.getByRole("button", { name: "Next role" }))
    expect(activeBadge()).toContain("Architect & Backend")
    fireEvent.click(view.getByRole("button", { name: "Previous role" }))
    expect(activeBadge()).toContain("Design & Frontend")

    fireEvent.click(view.getByRole("button", { name: "Content Writer" }))
    expect(activeBadge()).toContain("Content Writer")

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-offset="1"]')!)
    expect(activeBadge()).toContain("Design & Frontend")

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-offset="0"]')!)
    expect(onPickRole).toHaveBeenCalledWith("design-frontend")
    fireEvent.click(view.getByRole("button", { name: "Use this role" }))
    expect(onPickRole).toHaveBeenCalledTimes(2)
    fireEvent.click(view.getByRole("button", { name: "Start from scratch" }))
    expect(onStartBlank).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain(
      "Connect a machine first to apply starter instructions.",
    )
    view.unmount()
  })

  it("shows honest offline note when no machine is online", () => {
    const view = render(
      <BotRolesDialog
        open
        onOpenChange={vi.fn()}
        onPickRole={vi.fn()}
        onStartBlank={vi.fn()}
        hasOnlineMachine={false}
      />,
    )
    expect(document.body.textContent).toContain(
      "Connect a machine first to apply starter instructions.",
    )
    view.unmount()
  })

  it("handles pointer tilt, horizontal drag swipe, click suppression, and mobile orientation sensors", async () => {
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    )
    const requestPermission = vi.fn().mockResolvedValue("granted")
    const win = window as Window & { DeviceOrientationEvent?: unknown }
    const prevOrientation = win.DeviceOrientationEvent
    win.DeviceOrientationEvent = { requestPermission }
    mocks.isMobile = true
    mocks.hoverCapable = false

    const onPickRole = vi.fn()
    const view = render(
      <BotRolesDialog
        open
        onOpenChange={vi.fn()}
        onPickRole={onPickRole}
        onStartBlank={vi.fn()}
        hasOnlineMachine
      />,
    )
    try {
      const stage = document.querySelector<HTMLDivElement>('[aria-label="Built-in bot roles"]')!
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 400,
        bottom: 300,
        width: 400,
        height: 300,
        toJSON: () => ({}),
      } as DOMRect)

      fireEvent.pointerMove(stage, { pointerType: "mouse", clientX: 320, clientY: 80 })
      act(() => {
        for (let i = 0; i < 6; i++) rafCallbacks.shift()?.(i * 16)
      })
      const center = document.querySelector<HTMLButtonElement>('[data-offset="0"]')!
      expect(center.style.transform).toContain("rotateY")
      fireEvent.pointerLeave(stage, { pointerType: "mouse" })
      act(() => {
        for (let i = 0; i < 60 && rafCallbacks.length > 0; i++) {
          rafCallbacks.shift()?.(200 + i * 32)
        }
      })

      fireEvent.pointerDown(center, { pointerType: "touch", pointerId: 1, clientX: 220, clientY: 150 })
      fireEvent.pointerMove(stage, { pointerType: "touch", pointerId: 1, clientX: 140, clientY: 155 })
      fireEvent.pointerUp(stage, { pointerType: "touch", pointerId: 1, clientX: 140, clientY: 155 })
      expect(document.querySelector('[data-slot="bot-roles-active-badge"]')?.textContent).toContain(
        "Architect & Backend",
      )

      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-offset="0"]')!)
      expect(onPickRole).not.toHaveBeenCalled()
      await waitFor(() => expect(requestPermission).toHaveBeenCalledOnce())

      act(() => {
        dispatchOrientation(10, 5)
        dispatchOrientation(10.1, 5.1)
        dispatchOrientation(20, 15)
      })
      act(() => {
        rafCallbacks.shift()?.(1200)
      })
    } finally {
      view.unmount()
      mocks.isMobile = false
      mocks.hoverCapable = true
      win.DeviceOrientationEvent = prevOrientation
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
      matchMediaSpy.mockRestore()
    }
  })
})

describe("CreateBotSheet role template picker, bio behavior, offline parity, and telemetry", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useMachines.mockReturnValue({ machines: [makeMachine()] })
    mocks.createMutateAsync.mockResolvedValue({
      bot: { id: "bot-1", name: "Nova" },
      dmId: "dm-1",
    })
  })

  it("pre-fills bio from initialTemplateId, updates untouched bio, preserves custom bio, and submits memoryMd", async () => {
    const view = renderCommunity(
      <CreateBotSheet open onOpenChange={vi.fn()} initialTemplateId="design-frontend" />,
    )
    const bioInput = view.getByPlaceholderText("What is this bot for?") as HTMLTextAreaElement
    await waitFor(() => {
      expect(bioInput.value).toBe("UI design, visual previews, and frontend code.")
    })

    fireEvent.click(view.getByRole("radio", { name: "Architect & Backend" }))
    expect(bioInput.value).toBe("System design, backend code, tests, and code review.")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "bot_template.select",
      surface: "bot_create",
      target: "architect-backend",
    })

    fireEvent.click(view.getByRole("radio", { name: "Blank" }))
    expect(bioInput.value).toBe("")

    fireEvent.change(bioInput, { target: { value: "My custom frontend helper" } })
    fireEvent.click(view.getByRole("radio", { name: "Content Writer" }))
    expect(bioInput.value).toBe("My custom frontend helper")

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Create bot" }))
    })
    await waitFor(() => expect(mocks.createMutateAsync).toHaveBeenCalledOnce())
    const payload = mocks.createMutateAsync.mock.calls[0]?.[0] as {
      description?: string
      memoryMd?: string
    }
    expect(payload.description).toBe("My custom frontend helper")
    expect(payload.memoryMd).toBe(getBotTemplateById("content-writer")?.memoryMd)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "feature",
      name: "bot_template.apply",
      surface: "bot_create",
      target: "content-writer",
      outcome: "ok",
    })
    view.unmount()
  })

  it("omits memoryMd and shows honest offline note when selected machine is offline", async () => {
    mocks.useMachines.mockReturnValue({
      machines: [makeMachine({ id: "m-1", status: "online" })],
    })
    const view = renderCommunity(
      <CreateBotSheet open onOpenChange={vi.fn()} initialTemplateId="ops-monitoring" />,
    )
    const bioInput = view.getByPlaceholderText("What is this bot for?") as HTMLTextAreaElement
    await waitFor(() => {
      expect(bioInput.value).toBe("Live logs, alerts, daily digests, and speed checks.")
    })
    expect(view.container.textContent).not.toContain(
      "Connect this machine first to apply starter instructions.",
    )

    mocks.useMachines.mockReturnValue({
      machines: [makeMachine({ id: "m-1", status: "offline" })],
    })
    view.rerender(<CreateBotSheet open onOpenChange={vi.fn()} initialTemplateId="ops-monitoring" />)
    expect(view.container.textContent).toContain(
      "Connect this machine first to apply starter instructions.",
    )

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Create bot" }))
    })
    await waitFor(() => expect(mocks.createMutateAsync).toHaveBeenCalledOnce())
    const payload = mocks.createMutateAsync.mock.calls[0]?.[0] as {
      description?: string
      memoryMd?: string
    }
    expect(payload.description).toBe("Live logs, alerts, daily digests, and speed checks.")
    expect(payload.memoryMd).toBeUndefined()
    expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "bot_template.apply" }),
    )
    view.unmount()
  })

  it("renders Allow operating other machines copy on BotRemoteMachinesField", () => {
    const view = render(<BotRemoteMachinesField checked onCheckedChange={vi.fn()} />)
    expect(view.container.textContent).toContain("Allow operating other machines")
    expect(view.getByRole("switch", { name: "Allow operating other machines" })).toBeTruthy()
    view.unmount()
  })
})
