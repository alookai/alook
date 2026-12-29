import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotSummary } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import type { BotListController, BotMachineGroup } from "./bot-list-types"
import { act, fireEvent, render, setupUser } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  avatar: vi.fn(),
  provider: vi.fn(),
  quota: vi.fn(),
}))

vi.mock("@/components/icons/lucide", () => ({
  Activity: "activity-icon",
  ChevronDown: "chevron-icon",
  Link2: "link-icon",
  Monitor: "monitor-icon",
  MoreVertical: "more-icon",
  Network: "network-icon",
  RotateCcw: "reset-icon",
}))
vi.mock("@/components/avatar", () => ({
  AgentAvatar: (props: unknown) => {
    mocks.avatar(props)
    return React.createElement("mock-avatar")
  },
}))
vi.mock("@/components/brand/provider-logo", () => ({
  ProviderLogo: (props: unknown) => {
    mocks.provider(props)
    return React.createElement("mock-provider")
  },
}))
vi.mock("./bot-quota-summary", () => ({
  MachineQuotaSummary: (props: unknown) => {
    mocks.quota(props)
    return React.createElement("quota-summary", props as Record<string, unknown>)
  },
}))
vi.mock("@/components/ui/card", () => ({
  Card: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("mock-card", props, children),
}))
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("button", props, children),
}))
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: React.PropsWithChildren) => React.createElement("div", null, children),
  DropdownMenuContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("div", props, children),
  DropdownMenuItem: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("button", {
      ...props,
      "data-host": "menu-item",
      "data-variant": props.variant,
    }, children),
  DropdownMenuTrigger: ({ render }: { render: React.ReactElement }) => render,
}))

import { renderBotMachineGroup } from "./bot-list-machine-group"
import { makeBotListController } from "@/test/bot-list-fixtures"

const bot = (overrides: Partial<BotSummary> = {}): BotSummary => ({
  id: "b1",
  name: "Blake",
  description: "",
  image: null,
  avatarVersion: 0,
  machineId: "mac1",
  runtime: "claude",
  modelName: "claude-opus-4-6",
  reasoningEffort: null,
  runtimeConfigRevision: 0,
  isActive: true,
  lastRefreshContextAt: null,
  ...overrides,
})

function controller(overrides: Partial<BotListController> = {}): BotListController {
  return makeBotListController({
    profilesByUserId: new Map([["b1", { id: "b1", presence: "offline" }]]),
    machineName: () => "My Mac",
    ...overrides,
  })
}

const group = (overrides: Partial<BotMachineGroup> = {}): BotMachineGroup => ({
  machineId: "mac1",
  machine: { id: "mac1", displayName: "My Mac", hostname: "mac", status: "online" } as BotMachineGroup["machine"],
  bots: [bot()],
  ...overrides,
})

const text = (node: Node): string => node.textContent ?? ""

describe("renderBotMachineGroup", () => {
  beforeEach(() => vi.clearAllMocks())

  it("keeps the keyed/ref-owned group, card projection, status, and reconnect action", () => {
    const bringMachineOnline = vi.fn()
    const state = controller({ bringMachineOnline })
    const element = renderBotMachineGroup(group(), state)
    expect(element.key).toBe("mac1")
    const renderer = render(element)
    const groupNode = renderer.container.firstElementChild
    expect(state.groupRefs.current.mac1).toBe(groupNode)
    expect(renderer.container.querySelector("mock-card")).not.toBeNull()
    expect(renderer.getByRole("button", { name: "Collapse My Mac" }))
      .toHaveAttribute("aria-expanded", "true")
    expect(mocks.avatar).toHaveBeenCalledWith(expect.objectContaining({
      name: "Blake",
      avatarUrl: null,
      seed: "b1",
      size: 40,
    }))
    expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({ provider: "claude" }))
    expect(renderer.getByTestId(tid.botCardModel)).toHaveTextContent("opus-4-6")
    expect(mocks.quota).toHaveBeenCalledWith({ machineId: "mac1", entries: undefined })

    const reconnect = renderer.getByRole("button", { name: "Bring online" })
    const stopPropagation = vi.fn()
    const click = new MouseEvent("click", { bubbles: true })
    Object.defineProperty(click, "stopPropagation", { value: stopPropagation })
    act(() => reconnect.dispatchEvent(click))
    expect(stopPropagation).toHaveBeenCalledOnce()
    expect(bringMachineOnline).toHaveBeenCalledWith("mac1")
  })

  it("keeps machine presence independent from bot presence and projects Restart all", () => {
    const setConfirmResetMachine = vi.fn()
    const renderer = render(renderBotMachineGroup(
      group({ machine: { id: "mac1", displayName: "My Mac", status: "online" } as BotMachineGroup["machine"] }),
      controller({ profilesByUserId: new Map([["b1", { id: "b1", presence: "offline" }]]), setConfirmResetMachine }),
    ))
    expect(renderer.getByText("Offline")).toBeInTheDocument()
    fireEvent.click(renderer.getByRole("button", { name: "Restart all" }))
    expect(setConfirmResetMachine).toHaveBeenCalledWith("mac1")

    renderer.rerender(renderBotMachineGroup(
      group({ machine: { id: "mac1", displayName: "My Mac", status: "offline" } as BotMachineGroup["machine"] }),
      controller({ profilesByUserId: new Map([["b1", { id: "b1", presence: "offline" }]]), setConfirmResetMachine }),
    ))
    expect(renderer.getByText("My Mac")).toBeInTheDocument()
  })

  it("renders menu actions, keeps entitlement separate from presence, and scopes pending", () => {
    const setBotActive = vi.fn()
    const activeBot = bot({ id: "active", name: "Active Bot" })
    const inactiveBot = bot({ id: "inactive", name: "Inactive Bot", isActive: false })
    const renderer = render(renderBotMachineGroup(
      group({ bots: [activeBot, inactiveBot] }),
      controller({
        profilesByUserId: new Map([
          ["active", { id: "active", presence: "online" }],
          ["inactive", { id: "inactive", presence: "online" }],
        ]),
        pendingActiveBotIds: new Set(["active"]),
        setBotActive,
      }),
    ))
    const activeSwitch = renderer.getByRole("button", { name: "Deactivate" })
    const inactiveSwitch = renderer.getByTestId(tid.botActive("inactive"))
    expect(activeSwitch).toBeDisabled()
    expect(activeSwitch).toHaveAttribute("aria-busy", "true")
    expect(inactiveSwitch).not.toBeDisabled()
    expect(renderer.getByTestId(tid.botActive("active"))).toBe(activeSwitch)
    expect(renderer.queryByRole("switch")).not.toBeInTheDocument()
    expect(renderer.getAllByText("Online")).toHaveLength(1)
    expect(renderer.getAllByText("Offline")).toHaveLength(1)
    expect(renderer.queryByRole("button", { name: "Bring online" })).not.toBeInTheDocument()
    const inlineActivate = renderer.getAllByRole("button", { name: "Activate" })
      .find((element) => !element.hasAttribute("data-host"))!
    fireEvent.click(inlineActivate)
    expect(setBotActive).toHaveBeenCalledWith(inactiveBot, true)
    fireEvent.click(inactiveSwitch)
    expect(setBotActive).toHaveBeenCalledWith(inactiveBot, true)
  })

  it("toggles the focused menu action with the keyboard", async () => {
    const setBotActive = vi.fn()
    const item = bot({ isActive: false })
    const renderer = render(renderBotMachineGroup(
      group({ bots: [item] }),
      controller({ setBotActive }),
    ))
    const activeSwitch = renderer.getByTestId(tid.botActive("b1"))
    activeSwitch.focus()
    expect(activeSwitch).toHaveFocus()
    await setupUser().keyboard(" ")
    expect(setBotActive).toHaveBeenCalledWith(item, true)
  })

  it("keeps full long names and model values available with bot actions", () => {
    const name = "Long name " + "W".repeat(100)
    const modelName = "provider/" + "W".repeat(180)
    const view = render(renderBotMachineGroup(group({ bots: [bot({ name, modelName })] }), controller()))
    expect(view.getByTitle(name)).toHaveTextContent(name)
    expect(view.getByTestId(tid.botCardModel)).toHaveAttribute("title", modelName)
    expect(view.getByTestId(tid.botCardModel)).toHaveTextContent(modelName)
    expect(view.getByRole("button", { name: "Bot actions" })).toBeEnabled()
  })

  it("projects machine-scoped quota once without rendering token usage inside bot rows", () => {
    const usage = {
      capability: "supported" as const,
      days: [{
        day: "2026-08-29",
        period: "closed" as const,
        metrics: {
          input: 20,
          output: 10,
          cache: 0,
        },
      }],
    }
    const codexQuota = {
      scope: { kind: "machine_backend" as const, machineId: "mac1", agentBackendId: "codex" },
      capability: "supported" as const,
      runtimeState: "healthy" as const,
      snapshot: { status: "pending" as const },
    }
    const claudeQuota = {
      scope: { kind: "machine_backend" as const, machineId: "mac1", agentBackendId: "claude" },
      capability: "supported" as const,
      runtimeState: "healthy" as const,
      snapshot: { status: "pending" as const },
    }
    const renderer = render(renderBotMachineGroup(
      group({
        machine: {
          id: "mac1",
          displayName: "My Mac",
          status: "online",
          quota: [codexQuota, claudeQuota],
        } as BotMachineGroup["machine"],
        bots: [
          bot({ id: "smaller", runtime: "codex", usage }),
          bot({ id: "larger", runtime: "claude", usage }),
        ],
      }),
      controller(),
    ))
    expect(renderer.queryByTestId(tid.botUsage("smaller"))).toBeNull()
    expect(renderer.queryByTestId(tid.botUsage("larger"))).toBeNull()
    expect(mocks.quota).toHaveBeenCalledTimes(1)
    expect(mocks.quota).toHaveBeenCalledWith({
      machineId: "mac1",
      entries: [codexQuota, claudeQuota],
    })
  })

  it("omits reconnect for an online bot even when its machine resolves", () => {
    const renderer = render(renderBotMachineGroup(
      group(),
      controller({ profilesByUserId: new Map([["b1", { id: "b1", presence: "online" }]]) }),
    ))
    expect(renderer.getByText("Online")).toBeInTheDocument()
    expect(renderer.queryAllByText("Bring online")).toHaveLength(0)
  })

  it("keeps target-only highlight, card keys, and awake formatting", () => {
    const item = bot({
      id: "awake",
      lastRefreshContextAt: new Date(Date.now() - 3_600_000).toISOString(),
    })
    const highlighted = renderBotMachineGroup(
      group({ bots: [item] }),
      controller({ highlightId: "mac1" }),
    )
    const plain = renderBotMachineGroup(
      group({ bots: [item] }),
      controller({ highlightId: "other" }),
    )
    expect(highlighted.props.className).not.toBe(plain.props.className)
    const body = React.Children.toArray(highlighted.props.children)[1] as React.ReactElement<{
      children: React.ReactElement[]
    }>
    expect(body.props.children[0]!.key).toBe("awake")

    const renderer = render(highlighted)
    expect(renderer.getByText("Awake 1h")).toBeInTheDocument()
  })

  it("keeps hidden collapse semantics and exact copied-Set toggling", () => {
    let nextSet: Set<string> | undefined
    const initial = new Set<string>()
    const setCollapsedMachines = vi.fn((updater: Set<string> | ((value: Set<string>) => Set<string>)) => {
      nextSet = typeof updater === "function" ? updater(initial) : updater
    })
    const state = controller({ collapsedMachines: initial, setCollapsedMachines })
    const renderer = render(renderBotMachineGroup(group(), state))
    fireEvent.click(renderer.getByRole("button", { name: "Collapse My Mac" }))
    expect(nextSet).toEqual(new Set(["mac1"]))
    expect(nextSet).not.toBe(initial)
    expect(initial).toEqual(new Set())

    let expandedSet: Set<string> | undefined
    const collapsed = new Set(["mac1"])
    const expandMachines = vi.fn((updater: Set<string> | ((value: Set<string>) => Set<string>)) => {
      expandedSet = typeof updater === "function" ? updater(collapsed) : updater
    })
    renderer.rerender(renderBotMachineGroup(group(), controller({
      collapsedMachines: collapsed,
      setCollapsedMachines: expandMachines,
    })))
    const expand = renderer.getByRole("button", { name: "Expand My Mac" })
    expect(expand).toHaveAttribute("aria-expanded", "false")
    expect(renderer.container.querySelectorAll("[hidden]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("mock-card")).toHaveLength(1)
    fireEvent.click(expand)
    expect(expandedSet).toEqual(new Set())
    expect(expandedSet).not.toBe(collapsed)
    expect(collapsed).toEqual(new Set(["mac1"]))
  })

  it("keeps menu order, testids, and selected-bot action projections", () => {
    const openMemberships = vi.fn()
    const openWebhooks = vi.fn()
    const openActivity = vi.fn()
    const setEditingBot = vi.fn()
    const setEditOpen = vi.fn()
    const setConfirmReset = vi.fn()
    const setBugReportBot = vi.fn()
    const setBugReportOpen = vi.fn()
    const setConfirmDelete = vi.fn()
    const chatWithBot = vi.fn()
    const item = bot()
    const renderer = render(renderBotMachineGroup(group({ bots: [item] }), controller({
      openMemberships,
      openWebhooks,
      openActivity,
      setEditingBot,
      setEditOpen,
      setConfirmReset,
      setBugReportBot,
      setBugReportOpen,
      setConfirmDelete,
      chatWithBot,
    })))
    const items = Array.from(renderer.container.querySelectorAll<HTMLButtonElement>(
      '[data-host="menu-item"]',
    ))
    expect(items.map(text)).toEqual([
      " Chat",
      " Servers & channels",
      " Triggers",
      " View activity",
      " Edit",
      " Restart",
      " Report a problem",
      " Deactivate",
      " Delete",
    ])
    expect(items[2]).toHaveAttribute("data-testid", tid.botWebhooksMenu("b1"))
    expect(items[5]).toHaveAttribute("data-testid", "bot-reset-session-item")
    expect(items[6]).toHaveAttribute("data-testid", "bot-report-problem-item")
    expect([0, 4, 6, 7].map((index) => items[index]!.firstElementChild?.localName))
      .toEqual(["span", "span", "span", "span"])
    expect(items[2]!.querySelectorAll("link-icon")).toHaveLength(1)
    expect(items[3]!.querySelectorAll("activity-icon")).toHaveLength(1)
    expect(items[5]!.querySelectorAll("reset-icon")).toHaveLength(1)
    expect(items[8]).toHaveAttribute("data-variant", "destructive")
    for (const item of items) fireEvent.click(item)
    expect(chatWithBot).toHaveBeenCalledTimes(1)
    expect(chatWithBot).toHaveBeenCalledWith(item)
    expect(openMemberships).toHaveBeenCalledWith(item)
    expect(openWebhooks).toHaveBeenCalledWith(item)
    expect(openActivity).toHaveBeenCalledWith(item)
    expect(setEditingBot).toHaveBeenCalledWith(item)
    expect(setEditOpen).toHaveBeenCalledWith(true)
    expect(setConfirmReset).toHaveBeenCalledWith(item)
    expect(setBugReportBot).toHaveBeenCalledWith({ id: "b1", name: "Blake" })
    expect(setBugReportOpen).toHaveBeenCalledWith(true)
    expect(setConfirmDelete).toHaveBeenCalledWith(item)
  })

  it("opens chat when clicking or activating a bot card without triggering on nested controls", async () => {
    const chatWithBot = vi.fn()
    const bringMachineOnline = vi.fn()
    const setEditingBot = vi.fn()
    const item = bot()
    const renderer = render(renderBotMachineGroup(
      group({ bots: [item] }),
      controller({ chatWithBot, bringMachineOnline, setEditingBot }),
    ))

    const card = renderer.getByRole("button", { name: "Chat with Blake" })
    fireEvent.click(renderer.getByText("Blake"))
    expect(chatWithBot).toHaveBeenCalledTimes(1)
    expect(chatWithBot).toHaveBeenCalledWith(item)

    const user = setupUser()
    card.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(chatWithBot).toHaveBeenCalledTimes(3)

    fireEvent.click(renderer.getByRole("button", { name: "Bring online" }))
    fireEvent.click(renderer.getByRole("button", { name: "Bot actions" }))
    fireEvent.click(renderer.getByRole("button", { name: "Edit" }))
    expect(bringMachineOnline).toHaveBeenCalledWith("mac1")
    expect(setEditingBot).toHaveBeenCalledWith(item)
    expect(chatWithBot).toHaveBeenCalledTimes(3)
  })

  it("uses the global profile for bot status and omits reconnect for unknown machines", () => {
    const renderer = render(renderBotMachineGroup(
      group({ machine: null }),
      controller({
        profilesByUserId: new Map([["b1", { id: "b1", presence: "online" }]]),
        machineName: () => "Unknown machine",
      }),
    ))
    expect(renderer.getByText("Online")).toBeInTheDocument()
    expect(renderer.queryAllByText("Bring online")).toHaveLength(0)
  })

  it("shows live context usage only for online bots and clears when offline or removed", () => {
    const renderer = render(renderBotMachineGroup(
      group({ bots: [bot({ id: "b1", name: "Online Bot" }), bot({ id: "b2", name: "Offline Bot" })] }),
      controller({
        profilesByUserId: new Map([
          ["b1", { id: "b1", presence: "online" }],
          ["b2", { id: "b2", presence: "offline" }],
        ]),
        botContextUsageById: new Map([
          ["b1", { used: 128_420, limit: 272_000 }],
          ["b2", { used: 90_000, limit: 200_000 }],
        ]),
      }),
    ))
    const indicators = renderer.container.querySelectorAll('[data-slot="bot-card-context"]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]).toHaveAttribute("title", "Chat memory: 47% full (128,420 / 272,000 tokens)")
    expect(indicators[0]).toHaveTextContent("128K / 272K")

    renderer.rerender(renderBotMachineGroup(
      group({ bots: [bot({ id: "b1", name: "Online Bot" })] }),
      controller({
        profilesByUserId: new Map([["b1", { id: "b1", presence: "online" }]]),
        botContextUsageById: new Map(),
      }),
    ))
    expect(renderer.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()
  })

  it("unifies owned bot card online state on botRuntimeById when direct peer presence lags or drifts", () => {
    const renderer = render(renderBotMachineGroup(
      group({
        machine: { id: "mac1", displayName: "My Mac", status: "online" } as BotMachineGroup["machine"],
        bots: [bot({ id: "b1", name: "Lagging Presence Bot" })],
      }),
      controller({
        profilesByUserId: new Map([["b1", { id: "b1", presence: "offline" }]]),
        botRuntimeById: new Map([
          ["b1", { botId: "b1", machineId: "mac1", online: true, state: "idle", clones: [] }],
        ]),
        botContextUsageById: new Map([
          ["b1", { used: 64_000, limit: 200_000 }],
        ]),
      }),
    ))
    expect(renderer.getByText("Online")).toBeInTheDocument()
    expect(renderer.queryByRole("button", { name: "Bring online" })).toBeNull()
    expect(renderer.container.querySelector('[data-slot="bot-card-context"]')).not.toBeNull()

    renderer.rerender(renderBotMachineGroup(
      group({
        machine: { id: "mac1", displayName: "My Mac", status: "offline" } as BotMachineGroup["machine"],
        bots: [bot({ id: "b1", name: "Lagging Presence Bot" })],
      }),
      controller({
        profilesByUserId: new Map([["b1", { id: "b1", presence: "online" }]]),
        botRuntimeById: new Map([
          ["b1", { botId: "b1", machineId: "mac1", online: false, state: "offline", clones: [] }],
        ]),
        botContextUsageById: new Map([
          ["b1", { used: 64_000, limit: 200_000 }],
        ]),
      }),
    ))
    expect(renderer.getByText("Offline")).toBeInTheDocument()
    expect(renderer.getByRole("button", { name: "Bring online" })).toBeInTheDocument()
    expect(renderer.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()
  })
})
