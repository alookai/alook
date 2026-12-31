import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMatchMediaMock, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { ApiError } from "@/lib/errors"

const leaveMock = vi.hoisted(() => vi.fn())
const refetchMock = vi.hoisted(() => vi.fn())
const defaultMembershipsData = {
  servers: [
    {
      id: "owned",
      name: "Owned server",
      handle: "Owned#1234",
      icon: null,
      canLeave: false,
      channels: [
        {
          id: "/Owned#1234/public",
          channelId: "public",
          name: "public",
          type: "text",
          visibility: "public",
          canLeave: false,
        },
        {
          id: "/Owned#1234/private",
          channelId: "private",
          name: "private",
          type: "text",
          visibility: "private",
          canLeave: true,
        },
      ],
    },
  ],
  groupDms: [
    {
      id: "/.group/ab12cd34",
      channelId: "ab12cd34",
      name: "Launch Crew",
      memberCount: 3,
      canLeave: true,
    },
  ],
}
const membershipsState = vi.hoisted(() => ({
  pending: false,
  confirmed: true,
  isPending: false,
  isError: false,
  isFetching: false,
  error: undefined as unknown,
  useDefaultData: true,
  customData: undefined as typeof defaultMembershipsData | undefined,
}))
vi.mock("@/hooks/community/use-bot-memberships", () => ({
  useBotMemberships: () => ({
    pending: membershipsState.pending,
    confirmed: membershipsState.confirmed,
    isPending: membershipsState.isPending,
    isError: membershipsState.isError,
    isFetching: membershipsState.isFetching,
    error: membershipsState.error,
    data: membershipsState.customData ?? (membershipsState.useDefaultData ? defaultMembershipsData : undefined),
    capture: () => () => {},
    leave: leaveMock,
    refetch: refetchMock,
  }),
}))
vi.mock("../shell/community-sheet", () => ({
  CommunitySheet: ({
    children,
    description,
    onOpenChange,
  }: React.PropsWithChildren<{
    description: React.ReactNode
    onOpenChange?: (open: boolean) => void
  }>) => (
    <div>
      {onOpenChange && (
        <button type="button" onClick={() => onOpenChange(false)}>
          Close
        </button>
      )}
      {description}
      {children}
    </div>
  ),
}))
vi.mock("@/components/avatar", () => ({
  AgentAvatar: ({ name, avatarUrl, seed, size }: { name: string; avatarUrl: string; seed: string; size: number }) => <span data-avatar-name={name} data-avatar-url={avatarUrl} data-avatar-seed={seed} data-avatar-size={size} />,
}))
vi.mock("../server-icon", () => ({ ServerIcon: () => <span /> }))
vi.mock("../entity-icon", () => ({ EntityIcon: () => <span /> }))

import { BotMembershipsSheet } from "./bot-memberships-sheet"

describe("bot membership owner restrictions", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    membershipsState.isError = false
    membershipsState.isPending = false
    membershipsState.isFetching = false
    membershipsState.error = undefined
    membershipsState.useDefaultData = true
    refetchMock.mockReset()
  })

  it("disables server and public exit while preserving private channel exit", async () => {
    vi.stubGlobal("matchMedia", createMatchMediaMock((query) => query.includes("hover: hover")))
    const result = render(
      <TooltipProvider delay={0}>
        <BotMembershipsSheet bot={{ id: "bot", name: "Bot", image: "/bot.png" }} open onOpenChange={() => {}} />
      </TooltipProvider>,
    )
    const avatar = result.container.querySelector("[data-avatar-seed]")
    expect(avatar?.getAttribute("data-avatar-seed")).toBe("bot")
    expect(avatar?.getAttribute("data-avatar-url")).toBe("/bot.png")
    expect(avatar?.getAttribute("data-avatar-name")).toBe("Bot")
    expect(avatar?.getAttribute("data-avatar-size")).toBe("24")
    for (const id of ["owned", "/Owned#1234/public"]) {
      const button = result.getByTestId(tid.botMembershipsLeave(id)) as HTMLButtonElement
      expect(button.disabled).toBe(true)
      expect(button.getAttribute("title")).toBeNull()
      expect(button.getAttribute("aria-label")).toMatch(/^Leave /)
      expect(button.textContent).toBe("")
      const trigger = button.closest<HTMLElement>('[data-slot="icon-button-disabled-trigger"]')
      expect(trigger).not.toBeNull()
      fireEvent.focus(trigger!)
      await waitFor(() => {
        expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(
          "The server owner cannot leave",
        )
      })
      fireEvent.blur(trigger!)
    }
    const privateExit = result.getByTestId(tid.botMembershipsLeave("/Owned#1234/private")) as HTMLButtonElement
    expect(privateExit.disabled).toBe(false)
    expect(result.getByTestId(tid.botMembershipsChannel("/Owned#1234/private")).querySelector('[aria-label="Private channel"]')).not.toBeNull()
    expect(result.getByTestId(tid.botMembershipsChannel("/Owned#1234/public")).querySelector('[aria-label="Private channel"]')).toBeNull()

    const groupSection = result.getByTestId(tid.botMembershipsGroupDms)
    expect(groupSection).toHaveTextContent("Group chats")
    expect(groupSection).toHaveTextContent("Launch Crew")
    expect(groupSection).toHaveTextContent("3")
    const groupLeave = result.getByTestId(tid.botMembershipsLeave("/.group/ab12cd34")) as HTMLButtonElement
    expect(groupLeave.disabled).toBe(false)
    fireEvent.click(groupLeave)
    await waitFor(() => {
      expect(result.getByTestId(tid.botMembershipsConfirm)).toHaveTextContent("Leave group chat")
    })
  })

  it("hides raw internal errors behind fallback and surfaces classified ApiError copy on leave", async () => {
    leaveMock
      .mockRejectedValueOnce(new Error("SQLITE_BUSY internal detail"))
      .mockRejectedValueOnce(
        new ApiError("Couldn't connect. Try another network.", 403, undefined, "/api/community/bots/bot/leave", {
          kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false,
        }),
      )
    const result = render(
      <TooltipProvider delay={0}>
        <BotMembershipsSheet bot={{ id: "bot", name: "Bot" }} open onOpenChange={() => {}} />
      </TooltipProvider>,
    )
    fireEvent.click(result.getByTestId(tid.botMembershipsLeave("/.group/ab12cd34")))
    const confirmBtn = await result.findByTestId(tid.botMembershipsConfirm)
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(result.getByRole("alert")).toHaveTextContent("Couldn't leave. Try again."))
    expect(result.getByRole("alert")).not.toHaveTextContent("SQLITE_BUSY")

    fireEvent.click(confirmBtn)
    await waitFor(() => expect(result.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network."))
  })

  it("renders contracted error titles and triggers Retry on initial and refresh load failures", () => {
    membershipsState.isError = true
    membershipsState.useDefaultData = false
    membershipsState.error = new Error("raw load failure")
    const view = render(
      <TooltipProvider delay={0}>
        <BotMembershipsSheet bot={{ id: "bot", name: "Bot" }} open onOpenChange={() => {}} />
      </TooltipProvider>,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't load servers and channels.")
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(refetchMock).toHaveBeenCalledTimes(1)

    membershipsState.useDefaultData = true
    view.rerender(
      <TooltipProvider delay={0}>
        <BotMembershipsSheet bot={{ id: "bot", name: "Bot" }} open onOpenChange={() => {}} />
      </TooltipProvider>,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't refresh servers and channels.")
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(refetchMock).toHaveBeenCalledTimes(2)
  })

  it("renders empty-channel server fallback and forwards sheet close", () => {
    const onOpenChange = vi.fn()
    membershipsState.customData = {
      servers: [
        {
          id: "empty-srv",
          name: "Empty Server",
          handle: "Empty#1234",
          icon: null,
          canLeave: true,
          channels: [],
        },
      ],
      groupDms: [],
    }
    try {
      const view = render(
        <TooltipProvider delay={0}>
          <BotMembershipsSheet bot={{ id: "bot", name: "Bot" }} open onOpenChange={onOpenChange} />
        </TooltipProvider>,
      )
      expect(view.getByText("No channels available")).toBeTruthy()
      fireEvent.click(screen.getByRole("button", { name: "Close" }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
    } finally {
      membershipsState.customData = undefined
    }
  })

  it("renders empty memberships state and server / public-channel leave confirmations", async () => {
    membershipsState.customData = { servers: [], groupDms: [] }
    try {
      const emptyView = render(
        <TooltipProvider delay={0}>
          <BotMembershipsSheet bot={{ id: "bot", name: "Nova" }} open onOpenChange={() => {}} />
        </TooltipProvider>,
      )
      expect(emptyView.getByText("Nova hasn't joined any servers or group chats.")).toBeTruthy()
      emptyView.unmount()

      membershipsState.customData = {
        servers: [
          {
            id: "srv-1",
            name: "Alpha Guild",
            handle: "Alpha#1234",
            icon: null,
            canLeave: true,
            channels: [
              {
                id: "/Alpha#1234/general",
                channelId: "ch-pub",
                name: "general",
                type: "text",
                visibility: "public",
                canLeave: true,
              },
            ],
          },
        ],
        groupDms: [],
      }
      const view = render(
        <TooltipProvider delay={0}>
          <BotMembershipsSheet bot={{ id: "bot", name: "Nova" }} open onOpenChange={() => {}} />
        </TooltipProvider>,
      )
      fireEvent.click(view.getByTestId(tid.botMembershipsLeave("srv-1")))
      await waitFor(() => {
        expect(view.getByText("Remove Nova from Alpha Guild?")).toBeTruthy()
        expect(
          view.getByText(
            "This bot will leave the server and all its channels and threads. Its past messages will remain.",
          ),
        ).toBeTruthy()
        expect(view.getByTestId(tid.botMembershipsConfirm)).toHaveTextContent("Leave server")
      })
      fireEvent.click(view.getByRole("button", { name: "Cancel" }))

      fireEvent.click(view.getByTestId(tid.botMembershipsLeave("/Alpha#1234/general")))
      await waitFor(() => {
        expect(view.getByText("Remove Nova from general in Alpha Guild?")).toBeTruthy()
        expect(
          view.getByText(
            "This is a public channel. To leave it, this bot must leave Alpha Guild and all its channels and threads. "
              + "Its past messages will remain.",
          ),
        ).toBeTruthy()
      })
    } finally {
      membershipsState.customData = undefined
    }
  })
})
