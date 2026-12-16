import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ServerIcon } from "./server-icon"

describe("ServerIcon seeded fallback", () => {
  it.each([16, 20, 40, 64])("keeps a white initial over the native icon backdrop at %ipx", (size) => {
    const html = renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name: "Alook",
      initial: "A",
      size,
    }))
    expect(html).toContain(`width:${size}px;height:${size}px`)
    expect(html).toContain('viewBox="0 0 80 80"')
    expect(html).toContain("text-white")
    expect(html).toContain(">A</span>")
  })

  it("keeps the seeded SVG stable across server renames", () => {
    const render = (name: string) => renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name,
      initial: name[0],
      size: 40,
    }))
    const svg = (html: string) => html.match(/<svg[\s\S]*<\/svg>/)?.[0]
    expect(svg(render("Alook"))).toBe(svg(render("Renamed")))
  })

  it("allows compact canonical callers to preserve their prior initial size", () => {
    const html = renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name: "Alook",
      initial: "A",
      size: 10,
      fontSize: 7,
    }))
    expect(html).toContain("width:10px;height:10px;font-size:7px")
    expect(html).not.toContain("-translate-x-0.5")
  })

  it("leaves uploaded icons untouched", () => {
    const html = renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name: "Alook",
      initial: "A",
      icon: "/icon.png",
    }))
    expect(html).toContain('role="img" aria-label="Alook"')
    expect(html).toContain('data-remote-image-kind="identity"')
    expect(html).toContain('src="/icon.png" alt=""')
    expect(html).not.toContain("<svg")

    const cjkUploadedHtml = renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name: "\u798f Alook",
      initial: "",
      icon: "/icon.png",
    }))
    expect(cjkUploadedHtml).toContain('role="img" aria-label="\u798f Alook"')
    expect(cjkUploadedHtml).toContain('src="/icon.png" alt=""')
  })

  it("omits Caveat stroke and horizontal shift and adds leading-none for CJK initials while keeping Latin identical", () => {
    for (const size of [24, 40]) {
      const cjkHtml = renderToStaticMarkup(createElement(ServerIcon, {
        id: "server-id",
        name: "\u798f Alook",
        initial: "\u798f",
        size,
      }))
      expect(cjkHtml).toContain("leading-none")
      expect(cjkHtml).not.toContain("[-webkit-text-stroke:0.5px_currentColor]")
      expect(cjkHtml).not.toContain("-translate-x-0.5")

      const latinHtml = renderToStaticMarkup(createElement(ServerIcon, {
        id: "server-id",
        name: "Alook",
        initial: "A",
        size,
      }))
      expect(latinHtml).toContain("[-webkit-text-stroke:0.5px_currentColor]")
      expect(latinHtml).toContain("-translate-x-0.5")
      expect(latinHtml).not.toContain("leading-none")
    }

    const cjkFolderTile = renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name: "\u798f Alook",
      initial: "\u798f",
      size: 10,
      fontSize: 7,
      decorativeInitial: true,
    }))
    expect(cjkFolderTile).toContain('data-initial="\u798f"')
    expect(cjkFolderTile).toContain("leading-none")
    expect(cjkFolderTile).not.toContain("[-webkit-text-stroke:0.5px_currentColor]")
    expect(cjkFolderTile).not.toContain("-translate-x-0.5")

    const latinFolderTile = renderToStaticMarkup(createElement(ServerIcon, {
      id: "server-id",
      name: "Alook",
      initial: "A",
      size: 10,
      fontSize: 7,
      decorativeInitial: true,
    }))
    expect(latinFolderTile).toContain('data-initial="A"')
    expect(latinFolderTile).toContain("[-webkit-text-stroke:0.5px_currentColor]")
    expect(latinFolderTile).not.toContain("-translate-x-0.5")
    expect(latinFolderTile).not.toContain("leading-none")
  })
})
