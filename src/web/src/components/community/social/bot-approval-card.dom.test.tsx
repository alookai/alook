import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, render, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FriendApprovalPayload } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  mutateAsync: vi.fn(async () => undefined),
  triggerMobileHaptic: vi.fn(),
  toast: vi.fn(),
  profiles: new Map<string, { id: string; name: string; discriminator: string; avatar?: string | null }>(),
}))

vi.mock("sonner", () => ({
  toast: mocks.toast,
}))

vi.mock("@/hooks/community/mutations/friends", () => ({
  useOwnerDecision: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
}))

vi.mock("@/lib/mobile-haptics", () => ({
  triggerMobileHaptic: mocks.triggerMobileHaptic,
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: (id?: string) => (id ? mocks.profiles.get(id) : undefined),
}))

import { tid } from "@/lib/community/testids"
import { BotApprovalCard } from "./bot-approval-card"

const approval: FriendApprovalPayload = {
  friendshipId: "fr_1",
  status: "pending",
  waitingOn: "you",
  otherProfile: { id: "u_alice", name: "Alice", discriminator: "0042", image: null, avatarVersion: 0 },
  botProfile: { id: "bot_zoe", name: "Zoe", discriminator: "0007", image: null, avatarVersion: 0 },
  waitingOnProfile: null,
}

describe("BotApprovalCard haptics", () => {
  beforeEach(() => {
    mocks.mutateAsync.mockReset().mockResolvedValue(undefined)
    mocks.triggerMobileHaptic.mockReset()
    mocks.toast.mockReset()
    mocks.profiles.clear()
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("triggers success haptic on approve and warning haptic on deny", async () => {
    const client = new QueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <BotApprovalCard approval={approval} />
      </QueryClientProvider>,
    )

    fireEvent.click(view.getByRole("button", { name: "Approve" }))
    await waitFor(() => {
      expect(mocks.mutateAsync).toHaveBeenCalledWith({ friendshipId: "fr_1", decision: "approve" })
      expect(mocks.triggerMobileHaptic).toHaveBeenCalledWith("success")
    })

    fireEvent.click(view.getByRole("button", { name: "Deny" }))
    await waitFor(() => {
      expect(mocks.mutateAsync).toHaveBeenCalledWith({ friendshipId: "fr_1", decision: "deny" })
      expect(mocks.triggerMobileHaptic).toHaveBeenCalledWith("warning")
    })
  })

  it("localizes error fallback and waiting states in English and zh-CN", async () => {
    const { ApiError } = await import("@/lib/errors")
    setLocale("zh-CN", { reload: false })
    mocks.mutateAsync.mockRejectedValueOnce("opaque-failure")
    const client = new QueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <BotApprovalCard approval={approval} />
      </QueryClientProvider>,
    )

    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith(m.community_social_bot_approval_error())
    })

    mocks.mutateAsync.mockRejectedValueOnce(
      new ApiError("already_resolved", 409, undefined, "/api/community/friends/fr_1/owner-decision", {
        domainCode: "already_resolved",
      }),
    )
    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith(m.community_social_err_already_resolved())
    })

    view.rerender(
      <QueryClientProvider client={client}>
        <BotApprovalCard
          approval={{ ...approval, waitingOn: "addressee", waitingOnProfile: null }}
        />
      </QueryClientProvider>,
    )
    expect(view.getByText(m.community_social_bot_approval_waiting_other())).toBeTruthy()
  })

  it("reveals hidden Bidi and zero-width chars in friend-approval participant names", () => {
    const client = new QueryClient()
    mocks.profiles.set("u_alice", {
      id: "u_alice",
      name: "Alice",
      discriminator: "0042",
      avatar: null,
    })
    mocks.profiles.set("bot_zoe", {
      id: "bot_zoe",
      name: "Zoe",
      discriminator: "0007",
      avatar: null,
    })
    const view = render(
      <QueryClientProvider client={client}>
        <BotApprovalCard approval={approval} />
      </QueryClientProvider>,
    )
    expect(view.queryByTestId(tid.approvalHiddenCharsNotice)).toBeNull()

    mocks.profiles.set("u_alice", {
      id: "u_alice",
      name: "Alice\u202e",
      discriminator: "0042",
      avatar: null,
    })
    mocks.profiles.set("bot_zoe", {
      id: "bot_zoe",
      name: "Zoe\u200b",
      discriminator: "0007",
      avatar: null,
    })
    view.rerender(
      <QueryClientProvider client={client}>
        <BotApprovalCard approval={{ ...approval }} />
      </QueryClientProvider>,
    )
    expect(view.getByTestId(tid.approvalHiddenCharsNotice)).toHaveAttribute("role", "note")
    expect(view.getByText("Alice[U+202E]#0042")).toBeTruthy()
    expect(view.getByText(/Alice\[U\+202E\].*Zoe\[U\+200B\]/)).toBeTruthy()
  })
})
