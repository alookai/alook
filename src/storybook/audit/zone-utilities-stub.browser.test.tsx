/// <reference types="vite/client" />

import "../preview/styles.css"
import "@/app/public-utilities.css"
import "@/app/community-utilities.css"
import "@/app/tools/tools-utilities.css"
import "../../web/blog/src/app/blog/blog-utilities.css"
import "../../web/blog/src/app/guides-utilities.css"

import publicUtilitiesInline from "@/app/public-utilities.css?inline"
import communityUtilitiesInline from "@/app/community-utilities.css?inline"
import toolsUtilitiesInline from "@/app/tools/tools-utilities.css?inline"
import blogUtilitiesInline from "@blog/app/blog/blog-utilities.css?inline"
import guidesUtilitiesInline from "@blog/app/guides-utilities.css?inline"
import relativeBlogUtilitiesInline from "../../web/blog/src/app/blog/blog-utilities.css?inline"
import relativeGuidesUtilitiesInline from "../../web/blog/src/app/guides-utilities.css?inline"

import { afterEach, describe, expect, it } from "vitest"
import { page } from "vitest/browser"
import { countUtilitiesLayerSheets } from "./focus-geometry-audit"

const HOST_ID = "zone-utilities-stub-test-host"

afterEach(() => {
  document.getElementById(HOST_ID)?.remove()
})

describe("storybook zone-utilities CSS stubbing", () => {
  it("stubs every alias, relative, and ?inline zone utility sheet to empty CSS", () => {
    const inlineSheets = [
      ["@/app/public-utilities.css?inline", publicUtilitiesInline],
      ["@/app/community-utilities.css?inline", communityUtilitiesInline],
      ["@/app/tools/tools-utilities.css?inline", toolsUtilitiesInline],
      ["@blog/app/blog/blog-utilities.css?inline", blogUtilitiesInline],
      ["@blog/app/guides-utilities.css?inline", guidesUtilitiesInline],
      ["../../web/blog/src/app/blog/blog-utilities.css?inline", relativeBlogUtilitiesInline],
      ["../../web/blog/src/app/guides-utilities.css?inline", relativeGuidesUtilitiesInline],
    ] as const

    for (const [label, css] of inlineSheets) {
      expect(css, `${label} must not emit @layer rules`).not.toContain("@layer")
      expect(css, `${label} must not emit CSS declarations`).not.toContain("{")
    }
  })

  it("keeps one @layer utilities sheet so sm:col-start-2 wins and MDX classes resolve", async () => {
    expect(countUtilitiesLayerSheets()).toBe(1)

    const host = document.createElement("div")
    host.id = HOST_ID
    host.innerHTML =
      '<div class="grid"><div data-probe="col" class="col-start-1 sm:col-start-2"></div>'
      + '<span data-probe="mdx"></span></div>'
    document.body.appendChild(host)

    const colProbe = host.querySelector<HTMLElement>('[data-probe="col"]')!
    const mdxProbe = host.querySelector<HTMLElement>('[data-probe="mdx"]')!
    // Assemble the MDX-only utility dynamically so Tailwind never harvests it from this test file.
    mdxProbe.classList.add(["scroll", "mt", "20"].join("-"))

    await page.viewport(1200, 800)
    try {
      expect(window.getComputedStyle(colProbe).gridColumnStart).toBe("2")
      expect(window.getComputedStyle(mdxProbe).scrollMarginTop).toBe("80px")
    } finally {
      await page.viewport(390, 844)
    }
  })
})
