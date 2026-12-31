import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  pathname: "/c",
  session: vi.fn(),
  dictUrls: {
    "zh-CN": "/_next/static/i18n/zh-CN.0123456789ab.js",
  } as Record<string, string>,
}))
vi.mock("next/navigation", () => ({ usePathname: () => mocks.pathname }))
vi.mock("#paraglide/dict-manifest", () => ({
  get LOCALE_DICT_URLS() {
    return mocks.dictUrls
  },
}))
vi.mock("@/lib/auth-session", () => ({ useSession: mocks.session, authClient: {} }))
vi.mock("@/components/community/shell/community-account-pending-frame", () => ({
  CommunityAccountPendingFrame: ({ pathname }: { pathname: string }) => createElement("main", { "data-pathname": pathname }, "Public frame"),
}))
vi.mock("./community-shell", () => ({ CommunityShell: () => { throw new Error("Private shell rendered on server") } }))
import CommunityLayout from "./layout"

afterEach(() => {
  mocks.pathname = "/c"
  for (const key of Object.keys(mocks.dictUrls)) delete mocks.dictUrls[key]
  mocks.dictUrls["zh-CN"] = "/_next/static/i18n/zh-CN.0123456789ab.js"
})

describe("public community document", () => {
  it("emits identical neutral HTML independent of route and authentication", () => {
    const home = renderToString(createElement(CommunityLayout))
    mocks.pathname = "/c/channels/private-server/private-channel"
    const deep = renderToString(createElement(CommunityLayout))
    expect(deep).toBe(home)
    expect(home).toContain('data-community-shell="public"')
    expect(home).toContain('data-pathname="/c"')
    expect(home).toContain("__ALOOK_LOCALE_DICT_READY__")
    expect(home).not.toContain("private-server")
    expect(home).not.toContain("initialSeed")
    expect(mocks.session).not.toHaveBeenCalled()
  })

  it("omits the client-shell locale dict bootstrap script when no non-en dict URLs are configured", () => {
    delete mocks.dictUrls["zh-CN"]
    const html = renderToString(createElement(CommunityLayout))
    expect(html).toContain('data-community-shell="public"')
    expect(html).not.toContain("__ALOOK_LOCALE_DICT_READY__")
  })
})
