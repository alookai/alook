import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { CHANGELOG_ENTRIES } from "@/lib/changelog"
import {
  LandingReleaseSection,
  buildReleaseHeatmapWindow,
} from "./landing-page"

describe("30-day release heatmap and slide-in section", () => {
  it("builds a deterministic 30-day UTC window anchored to entries[0].date", () => {
    const windowData = buildReleaseHeatmapWindow(CHANGELOG_ENTRIES, 30)
    expect(windowData.anchorDate).toBe(CHANGELOG_ENTRIES[0]!.date)
    expect(windowData.days).toHaveLength(30)
    expect(windowData.totalReleases).toBe(32)
    expect(windowData.activeDays).toBe(21)

    const levels = new Set(windowData.days.map((day) => day.level))
    expect(levels).toEqual(new Set([0, 1, 2, 3]))

    const surgeDay = windowData.days.find((day) => day.date === "2026-12-16")
    expect(surgeDay).toMatchObject({
      label: "Dec 16",
      count: 3,
      level: 3,
      versions: ["v0.1.98", "v0.1.99", "v0.1.100"],
    })
  })

  it("renders 30 Button keycaps, legend-only footer, and 5 latest ships in resting state", () => {
    const { container } = render(
      <LandingReleaseSection entries={CHANGELOG_ENTRIES} containerClassName="site-container" />,
    )

    const section = screen.getByTestId("landing-release-section")
    expect(section).toHaveAttribute("aria-label", "Recently shipped")
    expect(section.getAttribute("id")).toBeNull()

    const heatmap = screen.getByTestId("landing-release-heatmap")
    const cells = heatmap.querySelectorAll('button[data-slot="button"][data-date]')
    expect(cells).toHaveLength(30)
    expect(heatmap).toHaveTextContent("32")
    expect(heatmap).toHaveTextContent("releases in 30 days")
    expect(heatmap).toHaveTextContent("21 active days")
    expect(heatmap).toHaveTextContent("Less")
    expect(heatmap).toHaveTextContent("More")
    expect(heatmap).not.toHaveTextContent("Nov 19")
    expect(container.querySelector('[data-testid="landing-release-heatmap-readout"]')).toBeNull()

    for (const entry of CHANGELOG_ENTRIES.slice(0, 5)) {
      expect(screen.getByTestId(`landing-release-card-${entry.version}`)).toHaveAttribute(
        "href",
        `/changelog#${entry.version}`,
      )
    }
    expect(screen.getByTestId("landing-release-featured")).toHaveAttribute("href", "/download")
    expect(screen.getByTestId("landing-release-explore-more")).toHaveAttribute("href", "/changelog")
  })

  it("slides in selected day releases and resets via Back to latest, re-click, or Escape", () => {
    const { container } = render(
      <LandingReleaseSection entries={CHANGELOG_ENTRIES} containerClassName="site-container" />,
    )

    const dec16 = container.querySelector<HTMLButtonElement>('button[data-date="2026-12-16"]')!
    expect(dec16).not.toBeNull()

    // Select Dec 16 -> 3 releases slide in
    fireEvent.click(dec16)
    expect(dec16).toHaveAttribute("aria-pressed", "true")
    expect(dec16).toHaveAttribute("data-selected", "true")

    const dayPanel = screen.getByTestId("landing-release-day-panel")
    expect(dayPanel).toHaveTextContent("Dec 16")
    expect(dayPanel).toHaveTextContent("3 releases")
    expect(screen.getByTestId("landing-release-card-v0.1.100")).toBeVisible()
    expect(screen.getByTestId("landing-release-card-v0.1.99")).toBeVisible()
    expect(screen.getByTestId("landing-release-card-v0.1.98")).toBeVisible()
    expect(screen.queryByTestId("landing-release-featured")).toBeNull()

    // Back to latest restores resting 5 latest ships
    fireEvent.click(screen.getByTestId("landing-release-back-latest"))
    expect(screen.queryByTestId("landing-release-day-panel")).toBeNull()
    expect(dec16).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("landing-release-featured")).toBeVisible()

    // Re-click toggles off cleanly
    fireEvent.click(dec16)
    expect(screen.getByTestId("landing-release-day-panel")).toBeVisible()
    fireEvent.click(dec16)
    expect(screen.queryByTestId("landing-release-day-panel")).toBeNull()

    // 0-release day renders calm empty state, Escape clears it
    const emptyBtn = container.querySelector<HTMLButtonElement>('button[data-level="0"]')!
    fireEvent.click(emptyBtn)
    expect(screen.getByTestId("landing-release-day-panel")).toHaveTextContent("No releases shipped on")
    fireEvent.keyDown(emptyBtn, { key: "Escape" })
    expect(screen.queryByTestId("landing-release-day-panel")).toBeNull()
  })
})

describe("landing CSS layout and optical contracts", () => {
  it("extends main.page > .footer through --app-safe-area-bottom to prevent iOS Safari two-tone gap", () => {
    const css = readFileSync(resolve(import.meta.dirname, "landing-page.module.css"), "utf8")
    expect(css).toMatch(
      /main\.page\s*>\s*\.footer\s*\{[^}]*margin-bottom:\s*calc\(-1\s*\*\s*var\(--app-safe-area-bottom\)\)[^}]*padding-bottom:\s*var\(--app-safe-area-bottom\)/s,
    )
    expect(css).toMatch(/@media\s*\(max-width:\s*639px\)[\s\S]*main\.page\s*>\s*\.footer\s*\{[^}]*padding-bottom:\s*max\(24px,\s*var\(--app-safe-area-bottom\)\)/)
  })

  it("reserves right-edge optical clearance on HandAccent so slanted Caveat glyphs clear upright punctuation", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../brand/hand-accent.module.css"), "utf8")
    expect(css).toMatch(/padding-inline-end:\s*0\.1[0-9]*em/)
  })

  it("sizes Section 2 interactive shell frame with viewport-adaptive dvh clamp bounds", () => {
    const css = readFileSync(resolve(import.meta.dirname, "landing-interactive-shell.module.css"), "utf8")
    expect(css).toMatch(/\.frame\s*\{[^}]*height:\s*clamp\([^)]*100dvh[^)]*\)/s)
  })
})
