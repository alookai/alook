import { afterEach, describe, expect, it } from "vitest"
import { readComputedEmbedTheme } from "./embed-theme"
import { THEME_PACK_ATTR } from "./registry"

afterEach(() => {
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
})

describe("readComputedEmbedTheme", () => {
  it("extracts resolved semantic tokens, font stacks, and active theme pack metadata", () => {
    document.documentElement.setAttribute(THEME_PACK_ATTR, "technostalgia")
    const host = document.createElement("div")
    document.body.appendChild(host)
    const sheet = document.createElement("style")
    sheet.textContent = ":root { --background: #faf6ee; --foreground: #1f1a15; --surface-raised: #fffdf8; --font-sans: 'DM Sans', sans-serif; --font-mono: 'DM Mono', monospace; }"
    document.head.appendChild(sheet)
    try {
      const embed = readComputedEmbedTheme(host, false, ["background", "foreground", "surface-raised", "font-sans", "font-mono"])
      expect(embed.themeId).toBe("technostalgia")
      expect(embed.scheme).toBe("light")
      expect(embed.dark).toBe(false)
      expect(embed.variables["--background"]).toBe("#faf6ee")
      expect(embed.variables["--foreground"]).toBe("#1f1a15")
      expect(embed.variables["--surface-raised"]).toBe("#fffdf8")
      expect(embed.variables["--font-sans"]).toContain("DM Sans")
      expect(embed.variables["--font-mono"]).toContain("DM Mono")
    } finally {
      sheet.remove()
      host.remove()
    }
  })

  it("falls back safely to default pack when root attribute is missing or unknown", () => {
    document.documentElement.setAttribute(THEME_PACK_ATTR, "invalid-pack")
    const embed = readComputedEmbedTheme(document.documentElement, true, ["background"])
    expect(embed.themeId).toBe("technostalgia")
    expect(embed.scheme).toBe("dark")
    expect(embed.dark).toBe(true)
  })

  it("reads themeId and tokens from the nearest scoped theme ancestor before documentElement", () => {
    document.documentElement.setAttribute(THEME_PACK_ATTR, "technostalgia")
    const serverSurface = document.createElement("div")
    serverSurface.setAttribute(THEME_PACK_ATTR, "festive-lights")
    serverSurface.style.setProperty("--background", "#0f0d09")
    const frameHost = document.createElement("div")
    serverSurface.appendChild(frameHost)
    document.body.appendChild(serverSurface)
    try {
      const embed = readComputedEmbedTheme(frameHost, true, ["background"])
      expect(embed.themeId).toBe("festive-lights")
      expect(embed.variables["--background"]).toBe("#0f0d09")
    } finally {
      serverSurface.remove()
    }
  })
})
