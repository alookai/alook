import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import ContactPage, { metadata } from "./page"

describe("ContactPage", () => {
  it("renders contact details, community links, and canonical metadata", () => {
    const html = renderToStaticMarkup(createElement(ContactPage))

    expect(html).toContain("Contact")
    expect(html).toContain("Let’s ")
    expect(html).toContain("talk")
    expect(html).toContain("Gus")
    expect(html).toContain("Builder &amp; Founder of Alook")
    expect(html).toContain('href="mailto:gus@alook.ai"')
    expect(html).toContain('href="https://x.com/im_gusye"')
    expect(html).toContain("Alook Support")
    expect(html).toContain("Discord")
    expect(metadata.title).toEqual({ absolute: "Contact — Alook" })
    expect(metadata.alternates).toMatchObject({ canonical: "https://alook.ai/contact" })
  })
})
