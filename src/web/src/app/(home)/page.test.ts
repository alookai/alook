import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/home/session-landing-page", () => ({ SessionLandingPage: () => null }))
import Page from "./page"
import { SessionLandingPage } from "@/components/home/session-landing-page"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
describe("public homepage prerender", () => {
  it("renders WebSite JSON-LD alongside the client session boundary without reading request credentials", () => {
    const page = Page()
    const children = Array.isArray(page.props.children) ? page.props.children : [page.props.children]
    const sessionChild = children.find((child: { type?: unknown }) => child?.type === SessionLandingPage)
    expect(sessionChild).toBeDefined()
    expect(sessionChild.props.releasePreview).toBe(LANDING_RELEASE_PREVIEW)

    const html = renderToStaticMarkup(page)
    const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)
    expect(match).not.toBeNull()
    expect(JSON.parse(match![1])).toMatchObject({
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: "Alook",
      alternateName: ["Alook AI", "alook.ai"],
      url: "https://alook.ai",
    })
    expect(mocks.headers).not.toHaveBeenCalled()
  })
})
