import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

const dictUrls = vi.hoisted((): Record<string, string> => ({
  "zh-CN": "/_next/static/i18n/zh-CN.0123456789ab.js",
}))

vi.mock("next/navigation", () => ({ usePathname: () => "/d" }))
vi.mock("#paraglide/dict-manifest", () => ({
  get LOCALE_DICT_URLS() {
    return dictUrls
  },
}))

import PublicDashboardPage from "./page"

afterEach(() => {
  for (const key of Object.keys(dictUrls)) delete dictUrls[key]
  dictUrls["zh-CN"] = "/_next/static/i18n/zh-CN.0123456789ab.js"
})

describe("PublicDashboardPage", () => {
  it("emits client-shell dict bootstrap script when non-en dict URLs exist and omits it when empty", () => {
    const withDict = renderToString(createElement(PublicDashboardPage))
    expect(withDict).toContain("__ALOOK_LOCALE_DICT_READY__")
    expect(withDict).toContain("/_next/static/i18n/zh-CN.0123456789ab.js")

    delete dictUrls["zh-CN"]
    const enOnly = renderToString(createElement(PublicDashboardPage))
    expect(enOnly).not.toContain("__ALOOK_LOCALE_DICT_READY__")
  })
})
