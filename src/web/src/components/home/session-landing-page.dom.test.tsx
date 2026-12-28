import { render } from "@/test/react-dom-harness"
import { afterEach, describe, expect, it, vi } from "vitest"
const state = vi.hoisted(() => ({ session: { data: null as { user: { id: string } } | null } }))
vi.mock("@/lib/auth-client", () => ({ useSession: () => state.session }))
vi.mock("./landing-page", () => ({
  LandingPage: ({ isLoggedIn, releaseEntries }: { isLoggedIn: boolean; releaseEntries?: readonly unknown[] }) => (
    <a href={isLoggedIn ? "/c/me" : "/sign-in"} data-release-count={releaseEntries?.length ?? 0}>
      {isLoggedIn ? "Open App" : "Get Started"}
    </a>
  ),
}))
import { LANDING_RELEASE_ENTRIES } from "@/lib/changelog-summary"
import { SessionLandingPage } from "./session-landing-page"
afterEach(() => { state.session.data = null })
describe("homepage session personalization", () => {
  it("switches the public CTA after session resolution and after logout", () => {
    const view = render(<SessionLandingPage releaseEntries={LANDING_RELEASE_ENTRIES} />)
    expect(view.getByRole("link").getAttribute("href")).toBe("/sign-in")
    expect(view.getByRole("link").getAttribute("data-release-count")).toBe(String(LANDING_RELEASE_ENTRIES.length))
    state.session.data = { user: { id: "viewer" } }
    view.rerender(<SessionLandingPage releaseEntries={LANDING_RELEASE_ENTRIES} />)
    expect(view.getByRole("link").getAttribute("href")).toBe("/c/me")
    state.session.data = null
    view.rerender(<SessionLandingPage releaseEntries={LANDING_RELEASE_ENTRIES} />)
    expect(view.getByRole("link").getAttribute("href")).toBe("/sign-in")
  })
})
