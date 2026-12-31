import { render } from "@/test/react-dom-harness"
import { afterEach, describe, expect, it, vi } from "vitest"
const state = vi.hoisted(() => ({ session: { data: null as { user: { id: string } } | null } }))
vi.mock("@/lib/auth-session", () => ({ useSession: () => state.session }))
vi.mock("./landing-page", () => ({
  LandingPage: ({
    isLoggedIn,
    releasePreview,
  }: {
    isLoggedIn: boolean
    releasePreview?: { recent: readonly unknown[] }
  }) => (
    <a href={isLoggedIn ? "/c/me" : "/sign-in"} data-release-count={releasePreview?.recent.length ?? 0}>
      {isLoggedIn ? "Open App" : "Get Started"}
    </a>
  ),
}))
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import { SessionLandingPage } from "./session-landing-page"
afterEach(() => { state.session.data = null })
describe("homepage session personalization", () => {
  it("switches the public CTA after session resolution and after logout", () => {
    const view = render(<SessionLandingPage releasePreview={LANDING_RELEASE_PREVIEW} />)
    const link = view.getByRole("link")
    expect(link.getAttribute("href")).toBe("/sign-in")
    expect(link.getAttribute("data-release-count")).toBe(String(LANDING_RELEASE_PREVIEW.recent.length))
    state.session.data = { user: { id: "viewer" } }
    view.rerender(<SessionLandingPage releasePreview={LANDING_RELEASE_PREVIEW} />)
    expect(view.getByRole("link").getAttribute("href")).toBe("/c/me")
    state.session.data = null
    view.rerender(<SessionLandingPage releasePreview={LANDING_RELEASE_PREVIEW} />)
    expect(view.getByRole("link").getAttribute("href")).toBe("/sign-in")
  })
})
