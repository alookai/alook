import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({ replace: vi.fn(), track: vi.fn() }))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
}))
vi.mock("@/lib/product-analytics", () => ({
  captureProductAnalytics: mocks.track,
}))
vi.mock("./invite-accept-client", () => ({
  InviteAcceptClient: ({ token }: { token: string }) => <div data-testid="invite-client">{token}</div>,
}))

import InvitePage from "./page"

beforeEach(() => {
  vi.clearAllMocks()
  document.cookie = "is_new_signup=; max-age=0; path=/"
  document.cookie = "is_sign_in=; max-age=0; path=/"
  document.cookie = "is_pending_onboarding=; max-age=0; path=/"
})

describe("InvitePage signup tracking", () => {
  it("tracks sign_up once and suppresses auto-onboarding without setting a pending cookie", async () => {
    document.cookie = "is_new_signup=email; path=/"
    render(await InvitePage({ params: Promise.resolve({ token: "tok-invite" }) }))

    expect(screen.getByTestId("invite-client")).toHaveTextContent("tok-invite")
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email" })
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("tracks sign_in_success for returning users and does not set a pending onboarding cookie", async () => {
    document.cookie = "is_sign_in=google; path=/"
    render(await InvitePage({ params: Promise.resolve({ token: "tok-invite" }) }))

    expect(screen.getByTestId("invite-client")).toHaveTextContent("tok-invite")
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_in_success", method: "google" })
    expect(mocks.replace).not.toHaveBeenCalled()
  })
})
