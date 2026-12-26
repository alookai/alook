import { describe, expect, it, vi } from "vitest"

const { localFont } = vi.hoisted(() => ({
  localFont: vi.fn((options: { variable: string }) => ({
    className: options.variable,
    style: { fontFamily: options.variable },
    variable: options.variable,
  })),
}))

vi.mock("next/font/local", () => ({ default: localFont }))


describe("local font configuration", () => {
  it("loads every design font from committed assets", async () => {
    vi.resetModules()
    const { caveat, dmMono, dmSans, literata } = await import("./fonts")
    expect(localFont.mock.calls.map(([options]) => options)).toEqual([
      {
        src: "./fonts/dm-sans-latin.woff2",
        variable: "--font-dm-sans",
        weight: "400 900",
        style: "normal",
        display: "swap",
        preload: true,
        adjustFontFallback: "Arial",
      },
      {
        src: [
          {
            path: "./fonts/dm-mono-latin-400.woff2",
            weight: "400",
            style: "normal",
          },
          {
            path: "./fonts/dm-mono-latin-500.woff2",
            weight: "500",
            style: "normal",
          },
        ],
        variable: "--font-dm-mono",
        display: "swap",
        preload: true,
        adjustFontFallback: false,
        fallback: [
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Monaco",
          "Consolas",
          "monospace",
        ],
      },
      {
        src: "./fonts/caveat-latin.woff2",
        variable: "--font-caveat",
        weight: "400 700",
        style: "normal",
        display: "swap",
        preload: false,
        adjustFontFallback: false,
      },
      {
        src: "./fonts/literata-latin.woff2",
        variable: "--font-literata",
        weight: "400 600",
        style: "normal",
        display: "swap",
        preload: false,
        adjustFontFallback: "Times New Roman",
      },
    ])
    expect([dmSans, dmMono, caveat, literata].map(font => font.variable)).toEqual([
      "--font-dm-sans",
      "--font-dm-mono",
      "--font-caveat",
      "--font-literata",
    ])
  })
})
