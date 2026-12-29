import officialBadgeAsset from "../../../public/official-server-badge-flat.svg?raw"
import partnerBadgeAsset from "../../../public/partner-server-badge-flat.svg?raw"
import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { OfficialServerBadge } from "./official-server-badge"

describe("server badge SVG assets", () => {
  it("loads the official badge as a standalone flat SVG without reflective effects", () => {
    render(createElement(OfficialServerBadge, { official: true }))
    const badge = screen.getByRole("img", { name: "Official server" })
    expect(badge).toHaveAttribute("src", "/official-server-badge-flat.svg")
    const document = new DOMParser().parseFromString(officialBadgeAsset, "image/svg+xml")
    expect(document.querySelector("parsererror")).toBeNull()
    expect(document.documentElement.localName).toBe("svg")
    expect(document.documentElement.getAttribute("viewBox")).toBe("0 0 24 24")
    expect(document.querySelector("linearGradient, radialGradient, filter")).toBeNull()
  })

  it("loads the partner Cobalt Spark badge as a standalone flat SVG without reflective effects", () => {
    render(createElement(OfficialServerBadge, { badge: "partner" }))
    const badge = screen.getByRole("img", { name: "Partner server" })
    expect(badge).toHaveAttribute("src", "/partner-server-badge-flat.svg")
    const document = new DOMParser().parseFromString(partnerBadgeAsset, "image/svg+xml")
    expect(document.querySelector("parsererror")).toBeNull()
    expect(document.documentElement.localName).toBe("svg")
    expect(document.documentElement.getAttribute("viewBox")).toBe("0 0 24 24")
    expect(document.querySelector("linearGradient, radialGradient, filter")).toBeNull()
    const paths = document.querySelectorAll("path")
    expect(paths).toHaveLength(2)
    expect(paths[0]?.getAttribute("fill")).toBe("#6E9EFF")
    expect(paths[0]?.getAttribute("stroke")).toBe("#17130D")
    expect(paths[0]?.getAttribute("stroke-width")).toBe("2")
    expect(paths[1]?.getAttribute("fill")).toBe("#17130D")
    expect(paths[1]?.getAttribute("d")).toBe(
      "M12 6.8 L13.4 10.6 L17.2 12 L13.4 13.4 L12 17.2 L10.6 13.4 L6.8 12 L10.6 10.6 Z",
    )
  })
})
