import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { OfficialServerBadge, getServerBadgeLabel } from "./official-server-badge"

describe("OfficialServerBadge", () => {
  it.each([false, undefined])("does not render for unofficial or older cached servers (%s)", (official) => {
    expect(renderToStaticMarkup(createElement(OfficialServerBadge, { official }))).toBe("")
  })

  it("does not render when badge is explicitly null even if legacy official is true", () => {
    expect(renderToStaticMarkup(createElement(OfficialServerBadge, { badge: null, official: true }))).toBe("")
  })

  it("renders the official flat asset with accessible identity and fixed size", () => {
    const html = renderToStaticMarkup(createElement(OfficialServerBadge, { official: true, className: "absolute" }))
    expect(html).toContain('alt="Official server"')
    expect(html).toContain('title="Official server"')
    expect(html).toContain('src="/official-server-badge-flat.svg"')
    expect(html).toContain('width="20"')
    expect(html).toContain('height="20"')
    expect(html).toContain('draggable="false"')
    expect(html).toContain("absolute")
  })

  it("renders the partner Cobalt Spark flat asset with accessible identity and fixed size", () => {
    const html = renderToStaticMarkup(
      createElement(OfficialServerBadge, { badge: "partner", className: "absolute" }),
    )
    expect(html).toContain('alt="Partner server"')
    expect(html).toContain('title="Partner server"')
    expect(html).toContain('src="/partner-server-badge-flat.svg"')
    expect(html).toContain('width="20"')
    expect(html).toContain('height="20"')
    expect(html).toContain('draggable="false"')
    expect(html).toContain("absolute")
  })

  it("resolves badge labels consistently for official, partner, and null", () => {
    expect(getServerBadgeLabel({ badge: "official" })).toBe("Official server")
    expect(getServerBadgeLabel({ badge: "partner" })).toBe("Partner server")
    expect(getServerBadgeLabel({ official: true })).toBe("Official server")
    expect(getServerBadgeLabel({ badge: null, official: true })).toBeNull()
    expect(getServerBadgeLabel({})).toBeNull()
  })
})
