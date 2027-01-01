import { describe, expect, it, vi, beforeEach } from "vitest"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import type { ServerSetupPayload } from "@alook/shared"
import { tid } from "@/lib/community/testids"

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  navigate: vi.fn(),
}))

vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.request }))

import { ServerSetupRequestCard } from "./server-setup-request-card"

function fixture(overrides: Partial<ServerSetupPayload> = {}): ServerSetupPayload {
  return {
    requestId: "req-1",
    status: "pending",
    requesterId: "bot-1",
    ownerUserId: "owner-1",
    createdAt: "2026-12-02T09:00:00.000Z",
    resolvedAt: null,
    name: "Growth Lab",
    description: "Weekly product experiments",
    reason: "Keep experiments organized in dedicated channels.",
    members: [
      { userId: "owner-1", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, isOwner: true },
      { userId: "bot-1", name: "Mireille", discriminator: "0002", image: null, avatarVersion: 0, isBot: true },
      { userId: "bot-2", name: "Thiago", discriminator: "0003", image: null, avatarVersion: 0, isBot: true },
    ],
    createdServer: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("ServerSetupRequestCard", () => {
  it("renders compact server name, invited member avatars and reason without category/channel clutter, and approves via PATCH", async () => {
    const request = fixture()
    const approved: ServerSetupPayload = {
      ...request,
      status: "approved",
      resolvedAt: "2026-12-02T09:01:00.000Z",
      createdServer: {
        id: "server-1",
        name: "growth-lab",
        discriminator: "1234",
        handle: "growth-lab#1234",
        defaultChannelId: "chan-1",
        channels: [{ id: "chan-1", name: "ideas", type: "text", ref: "/growth-lab#1234/ideas", visibility: "public" }],
      },
    }
    mocks.request.mockResolvedValue({ serverSetup: approved })

    render(<ServerSetupRequestCard request={request} messageId="msg-1" viewerUserId="owner-1" />)

    expect(screen.getByTestId(tid.serverSetupRequestCard)).toHaveAttribute("data-request-status", "pending")
    expect(screen.getByText("Growth Lab")).toBeInTheDocument()
    expect(screen.getByText("Keep experiments organized in dedicated channels.")).toBeInTheDocument()
    expect(screen.getByLabelText("Gus#1813")).toBeInTheDocument()
    expect(screen.getByLabelText("Mireille#0002")).toBeInTheDocument()
    expect(screen.getByLabelText("Thiago#0003")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.serverSetupApprove))
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "/api/community/servers/setup-requests/req-1",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ decision: "approve" }) }),
      ),
    )
  })

  it("hides action buttons for non-owner and shows Open server button after approval", () => {
    const { rerender } = render(
      <ServerSetupRequestCard request={fixture()} messageId="msg-1" viewerUserId="other-user" />,
    )
    expect(screen.queryByTestId(tid.serverSetupApprove)).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent(/Waiting for the bot's owner to approve/)

    rerender(
      <ServerSetupRequestCard
        request={fixture({
          status: "approved",
          createdServer: {
            id: "server-1",
            name: "growth-lab",
            discriminator: "1234",
            handle: "growth-lab#1234",
            defaultChannelId: "chan-1",
            channels: [],
          },
        })}
        messageId="msg-1"
        viewerUserId="owner-1"
      />,
    )
    expect(screen.queryByTestId(tid.serverSetupApprove)).toBeNull()
    expect(screen.getByTestId(tid.serverSetupOpen)).toBeInTheDocument()
  })

  it("shows Creating…, Declining…, and Declined status labels across decision states", async () => {
    let finishApprove!: (res: { serverSetup: ServerSetupPayload }) => void
    mocks.request.mockImplementationOnce(
      () => new Promise((resolve) => { finishApprove = resolve }),
    )
    const approveView = render(
      <ServerSetupRequestCard request={fixture()} messageId="msg-1" viewerUserId="owner-1" />,
    )
    fireEvent.click(screen.getByTestId(tid.serverSetupApprove))
    await waitFor(() => expect(screen.getByTestId(tid.serverSetupApprove)).toHaveTextContent("Creating…"))
    finishApprove({ serverSetup: fixture({ status: "approved" }) })
    approveView.unmount()

    let finishDecline!: (res: { serverSetup: ServerSetupPayload }) => void
    mocks.request.mockImplementationOnce(
      () => new Promise((resolve) => { finishDecline = resolve }),
    )
    const declineView = render(
      <ServerSetupRequestCard
        request={fixture({ requestId: "req-2" })}
        messageId="msg-2"
        viewerUserId="owner-1"
      />,
    )
    fireEvent.click(screen.getByTestId(tid.serverSetupDecline))
    await waitFor(() => expect(screen.getByTestId(tid.serverSetupDecline)).toHaveTextContent("Declining…"))
    finishDecline({ serverSetup: fixture({ requestId: "req-2", status: "declined" }) })

    declineView.rerender(
      <ServerSetupRequestCard
        request={fixture({ requestId: "req-3", status: "declined" })}
        messageId="msg-3"
        viewerUserId="owner-1"
      />,
    )
    expect(screen.getByText("Declined")).toBeInTheDocument()
    declineView.unmount()
  })

  it("renders singular localized member count for a single-member server setup request", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      const single = fixture({ members: [fixture().members[0]!] })
      const view = render(
        <ServerSetupRequestCard request={single} messageId="msg-one" viewerUserId="owner-1" />,
      )
      expect(view.getByText(m.community_social_invite_member_count_one())).toBeInTheDocument()
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("reveals hidden chars in server details and detects overflow members beyond 6 avatars", () => {
    const cleanView = render(
      <ServerSetupRequestCard request={fixture()} messageId="msg-c" viewerUserId="owner-1" />,
    )
    expect(cleanView.queryByTestId(tid.approvalHiddenCharsNotice)).toBeNull()
    cleanView.unmount()

    const dirty = fixture({
      name: "Lab\u202e",
      description: "Weekly\u200b notes",
      reason: "Organize\x1b[31m rooms",
    })
    const dirtyView = render(
      <ServerSetupRequestCard request={dirty} messageId="msg-d" viewerUserId="owner-1" />,
    )
    expect(dirtyView.getByTestId(tid.approvalHiddenCharsNotice)).toHaveAttribute("role", "note")
    expect(dirtyView.getByText("Lab[U+202E]")).toBeInTheDocument()
    expect(dirtyView.getByText("Weekly[U+200B] notes")).toBeInTheDocument()
    expect(dirtyView.getByText("Organize[U+001B][31m rooms")).toBeInTheDocument()
    dirtyView.unmount()

    const overflowMembers = Array.from({ length: 7 }, (_, idx) => ({
      userId: `u-${idx}`,
      name: idx === 6 ? "Eve\u202e" : `Member ${idx}`,
      discriminator: `000${idx}`,
      image: null,
      avatarVersion: 0,
      isBot: false,
    }))
    const overflowView = render(
      <ServerSetupRequestCard
        request={fixture({ members: overflowMembers })}
        messageId="msg-o"
        viewerUserId="owner-1"
      />,
    )
    expect(overflowView.getByTestId(tid.approvalHiddenCharsNotice)).toBeInTheDocument()
    overflowView.unmount()
  })
})
