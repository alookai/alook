import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CHANGELOG_ENTRIES, type ChangelogEntry } from "@/lib/changelog"
import {
  LANDING_RELEASE_ENTRIES,
  LANDING_RELEASE_PREVIEW,
  buildLandingReleasePreview,
} from "@/lib/changelog-summary"
import {
  LandingReleaseSection,
  buildReleaseHeatmapWindow,
} from "./landing-release-section"
import heatmapStyles from "./landing-release-heatmap.module.css"

const { trackLandingCtaClicked } = vi.hoisted(() => ({
  trackLandingCtaClicked: vi.fn(),
}))

vi.mock("@/lib/analytics", () => ({ trackLandingCtaClicked }))

beforeEach(() => {
  trackLandingCtaClicked.mockClear()
})

function makeEntry(version: ChangelogEntry["version"], date: string, summary: string): ChangelogEntry {
  return {
    version,
    date,
    summary,
    highlights: [summary],
    releaseUrl: `https://github.com/alookai/alook/releases/tag/${version}`,
  }
}

const FIXED_ENTRIES: readonly ChangelogEntry[] = [
  makeEntry("v0.1.102", "2026-12-18", "Latest desktop release"),
  makeEntry("v0.1.100", "2026-12-16", "Desktop installer polish"),
  makeEntry("v0.1.99", "2026-12-16", "Slides deck preview"),
  makeEntry("v0.1.98", "2026-12-16", "Channelized work threads"),
  makeEntry("v0.1.97", "2026-12-15", "Shared inbox filters"),
  makeEntry("v0.1.96", "2026-12-15", "Faster reconnects"),
  makeEntry("v0.1.95", "2026-12-14", "Bot schedule view"),
  makeEntry("v0.1.70", "2026-11-18", "Out-of-window historical release"),
]

describe("30-day release heatmap and slide-in section", () => {
  it("builds a deterministic 30-day UTC window anchored to entries[0].date and excludes older releases", () => {
    const windowData = buildReleaseHeatmapWindow(FIXED_ENTRIES, 30)
    expect(windowData.anchorDate).toBe("2026-12-18")
    expect(windowData.days).toHaveLength(30)
    expect(windowData.totalReleases).toBe(7)
    expect(windowData.activeDays).toBe(4)

    const levels = new Set(windowData.days.map((day) => day.level))
    expect(levels).toEqual(new Set([0, 1, 2, 3]))

    const surgeDay = windowData.days.find((day) => day.date === "2026-12-16")
    expect(surgeDay).toMatchObject({
      label: "Dec 16",
      count: 3,
      level: 3,
      versions: ["v0.1.98", "v0.1.99", "v0.1.100"],
    })
    expect(windowData.days.some((day) => day.date === "2026-11-18")).toBe(false)
  })

  it("renders h2 heading, 30 Button keycaps, legend-only footer, and 5 latest ships in resting state", () => {
    const { container } = render(
      <LandingReleaseSection entries={FIXED_ENTRIES} containerClassName="site-container" />,
    )

    const section = screen.getByTestId("landing-release-section")
    expect(section).toHaveAttribute("aria-label", "Recently shipped")
    expect(section.getAttribute("id")).toBeNull()
    expect(screen.getByRole("heading", { level: 2, name: /Recently shipped/i })).toBeVisible()

    const heatmap = screen.getByTestId("landing-release-heatmap")
    const cells = heatmap.querySelectorAll('button[data-slot="button"][data-date]')
    expect(cells).toHaveLength(30)
    expect(heatmap).toHaveTextContent("7")
    expect(heatmap).toHaveTextContent("releases in 30 days")
    expect(heatmap).toHaveTextContent("4 active days")
    expect(heatmap).toHaveTextContent("Less")
    expect(heatmap).toHaveTextContent("More")
    expect(heatmap).not.toHaveTextContent("Nov 19")
    expect(container.querySelector('[data-testid="landing-release-heatmap-readout"]')).toBeNull()

    for (const entry of FIXED_ENTRIES.slice(0, 5)) {
      expect(screen.getByTestId(`landing-release-card-${entry.version}`)).toHaveAttribute(
        "href",
        `/changelog#${entry.version}`,
      )
    }
    const featured = screen.getByTestId("landing-release-featured")
    expect(featured).toHaveAttribute("href", "/download")
    expect(featured).toHaveAttribute("data-variant", "outline")
    const exploreMore = screen.getByTestId("landing-release-explore-more")
    expect(exploreMore).toHaveAttribute("href", "/changelog")
    expect(exploreMore.parentElement?.parentElement).toHaveClass(heatmapStyles.sectionGrid)

    const cta = screen.getByTestId("landing-release-cta")
    expect(section).toHaveTextContent("We use Alook to ship Alook — and we ship a lot.")
    expect(cta).toHaveTextContent("Ship with Alook")
    expect(cta).toHaveAttribute("href", "/sign-in")
    expect(cta).toHaveAttribute("data-variant", "default")
    expect(cta).toHaveAttribute("data-size", "lg")
    expect(cta.parentElement).toHaveClass(heatmapStyles.ctaWrap)
    expect("cta" in heatmapStyles).toBe(false)
    expect(section.querySelectorAll('[data-variant="default"]')).toHaveLength(1)
  })

  it.each([
    { isLoggedIn: false, expectedLabel: "Ship with Alook", expectedHref: "/sign-in", expectedCta: "recently_shipped_get_started" },
    { isLoggedIn: true, expectedLabel: "Open Alook", expectedHref: "/c/me", expectedCta: "recently_shipped_open_app" },
  ])("wires auth-aware CTA label, href, and telemetry for signed-in=$isLoggedIn", ({ isLoggedIn, expectedLabel, expectedHref, expectedCta }) => {
    render(
      <div onClick={(event) => event.preventDefault()}>
        <LandingReleaseSection entries={FIXED_ENTRIES} containerClassName="site-container" isLoggedIn={isLoggedIn} />
      </div>,
    )

    const cta = screen.getByTestId("landing-release-cta")
    expect(cta).toHaveTextContent(expectedLabel)
    expect(cta).toHaveAttribute("href", expectedHref)
    expect(cta).toHaveAttribute("data-variant", "default")

    fireEvent.click(cta)
    expect(trackLandingCtaClicked).toHaveBeenCalledTimes(1)
    expect(trackLandingCtaClicked).toHaveBeenCalledWith(
      { cta_name: expectedCta },
      expect.objectContaining({ type: "click" }),
    )
  })

  it("slides in selected day releases and restores focus via Back to latest, re-click, or Escape", () => {
    const { container } = render(
      <LandingReleaseSection entries={FIXED_ENTRIES} containerClassName="site-container" />,
    )

    const dec16 = container.querySelector<HTMLButtonElement>('button[data-date="2026-12-16"]')!
    expect(dec16).not.toBeNull()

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
    expect(screen.getByTestId("landing-release-cta")).toBeVisible()

    const backButton = screen.getByTestId("landing-release-back-latest")
    expect(backButton).toHaveAttribute("data-slot", "button")
    fireEvent.click(backButton)
    expect(screen.queryByTestId("landing-release-day-panel")).toBeNull()
    expect(dec16).toHaveAttribute("aria-pressed", "false")
    expect(document.activeElement).toBe(dec16)
    expect(screen.getByTestId("landing-release-featured")).toBeVisible()

    fireEvent.click(dec16)
    expect(screen.getByTestId("landing-release-day-panel")).toBeVisible()
    fireEvent.click(dec16)
    expect(screen.queryByTestId("landing-release-day-panel")).toBeNull()

    const emptyBtn = container.querySelector<HTMLButtonElement>('button[data-level="0"]')!
    fireEvent.click(emptyBtn)
    expect(screen.getByTestId("landing-release-day-panel")).toHaveTextContent("No releases shipped on")
    fireEvent.keyDown(emptyBtn, { key: "Escape" })
    expect(screen.queryByTestId("landing-release-day-panel")).toBeNull()
  })

  it("renders real CHANGELOG_ENTRIES dynamically with 30 keycaps and the latest 5 releases", () => {
    const windowData = buildReleaseHeatmapWindow(CHANGELOG_ENTRIES, 30)
    expect(windowData.anchorDate).toBe(CHANGELOG_ENTRIES[0]!.date)
    expect(windowData.days).toHaveLength(30)
    expect(windowData.totalReleases).toBeGreaterThanOrEqual(1)
    expect(windowData.activeDays).toBeGreaterThanOrEqual(1)
    expect(windowData.activeDays).toBeLessThanOrEqual(30)

    render(<LandingReleaseSection entries={CHANGELOG_ENTRIES} containerClassName="site-container" />)
    const heatmap = screen.getByTestId("landing-release-heatmap")
    expect(heatmap.querySelectorAll('button[data-slot="button"][data-date]')).toHaveLength(30)
    for (const entry of CHANGELOG_ENTRIES.slice(0, 5)) {
      expect(screen.getByTestId(`landing-release-card-${entry.version}`)).toHaveAttribute(
        "href",
        `/changelog#${entry.version}`,
      )
    }
  })

  it("keeps LANDING_RELEASE_ENTRIES synced with CHANGELOG_ENTRIES 30-day window without highlight prose", () => {
    const fullWindow = buildReleaseHeatmapWindow(CHANGELOG_ENTRIES, 30)
    const summaryWindow = buildReleaseHeatmapWindow(LANDING_RELEASE_ENTRIES, 30)
    expect(summaryWindow).toEqual(fullWindow)
    expect(LANDING_RELEASE_ENTRIES.slice(0, 5)).toEqual(
      CHANGELOG_ENTRIES.slice(0, 5).map((entry) => ({
        version: entry.version,
        date: entry.date,
        summary: entry.summary,
        highlightCount: entry.highlights.length,
      })),
    )
    expect(buildLandingReleasePreview([])).toEqual({ anchorDate: "", recent: [], buckets: [] })
  })

  it("renders compact SSR preview identically and lazy-loads older day entries on heatmap click", async () => {
    const { container } = render(
      <LandingReleaseSection preview={LANDING_RELEASE_PREVIEW} containerClassName="site-container" />,
    )
    const heatmap = screen.getByTestId("landing-release-heatmap")
    expect(heatmap.querySelectorAll('button[data-slot="button"][data-date]')).toHaveLength(30)
    const latestEntry = LANDING_RELEASE_ENTRIES[0]!
    expect(screen.getByTestId(`landing-release-card-${latestEntry.version}`)).toBeVisible()

    // Click an older active day not in the top 5 recent releases -> lazy-loads full entries
    const recentDates = new Set(LANDING_RELEASE_PREVIEW.recent.map((e) => e.date))
    const olderEntry = LANDING_RELEASE_ENTRIES.find((e) => !recentDates.has(e.date))!
    const olderCell = container.querySelector<HTMLButtonElement>(`button[data-date="${olderEntry.date}"]`)!
    fireEvent.click(olderCell)
    await waitFor(() => {
      expect(screen.getByTestId(`landing-release-card-${olderEntry.version}`)).toBeVisible()
    })

    // Empty preview renders nothing
    const emptyView = render(<LandingReleaseSection containerClassName="site-container" />)
    expect(emptyView.container.firstChild).toBeNull()
  })
})
