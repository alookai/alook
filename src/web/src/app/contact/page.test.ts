import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import ContactPage, { metadata } from "./page"

describe("ContactPage", () => {
  it("renders contact details, community links, and canonical metadata", () => {
    const html = renderToStaticMarkup(createElement(ContactPage))
    const mainHtml = html.match(/<main[\s\S]*<\/main>/)?.[0] ?? ""

    expect(mainHtml).toContain("Contact")
    expect(mainHtml).toContain("Let&#x27;s ")
    expect(mainHtml).toContain("talk")
    expect(mainHtml).toContain("Gus")
    expect(mainHtml).toContain("Builder &amp; Founder of Alook")
    expect(mainHtml).toContain('href="mailto:gus@alook.ai"')
    expect(mainHtml).toContain('href="https://x.com/im_gusye"')
    expect(mainHtml).toContain("Alook")
    expect(mainHtml).toContain("gus#1813")
    expect(mainHtml).toContain("Alook Support")
    expect(mainHtml).not.toContain("Discord")
    expect(mainHtml).not.toContain("discord.com")
    expect(metadata.title).toEqual({ absolute: "Contact — Alook" })
    expect(metadata.description).not.toContain("Discord")
    expect(metadata.alternates).toMatchObject({ canonical: "https://alook.ai/contact" })
  })
})
