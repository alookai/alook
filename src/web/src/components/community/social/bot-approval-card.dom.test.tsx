import { fireEvent, render, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FriendApprovalPayload } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  mutateAsync: vi.fn(async () => undefined),
  triggerMobileHaptic: vi.fn(),
}))

vi.mock("@/hooks/community/mutations/friends", () => ({
  useOwnerDecision: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
}))

vi.mock("@/lib/mobile-haptics", () => ({
  triggerMobileHaptic: mocks.triggerMobileHaptic,
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: () => undefined,
}))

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
})
