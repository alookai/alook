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

const { trackLandingCtaClicked, lazyControl } = vi.hoisted(() => ({
  trackLandingCtaClicked: vi.fn(),
  lazyControl: { failNext: false },
}))

vi.mock("@/lib/analytics", () => ({ trackLandingCtaClicked }))
vi.mock("@/lib/changelog-summary.json", async (importOriginal) => {
  const actual = await importOriginal<{ default: readonly unknown[] }>()
  return {
    get default() {
      if (lazyControl.failNext) throw new Error("Simulated chunk load failure")
      return actual.default
    },
  }
})

beforeEach(() => {
  trackLandingCtaClicked.mockClear()
  lazyControl.failNext = false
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
    expect(cta.parentElement?.parentElement).toHaveClass(heatmapStyles.introBody)
    expect(heatmap.parentElement).toBe(cta.parentElement?.parentElement)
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
    expect(buildReleaseHeatmapWindow([]).days).toEqual([])

    // P2-3: O(1) bounded preview regardless of how many entries ship (>30 entries across >30 days)
    const synthetic = Array.from({ length: 40 }, (_, i) => {
      const d = new Date(Date.parse("2026-12-28T00:00:00Z") - i * 86_400_000).toISOString().slice(0, 10)
      return { version: `v0.2.${40 - i}` as const, date: d, summary: `Release ${i}`, highlightCount: 2 }
    })
    const bounded = buildLandingReleasePreview(synthetic)
    expect(bounded.recent).toHaveLength(5)
    expect(bounded.buckets).toHaveLength(30)
  })

  it("matches full entries 1:1 in SSR preview, handles lazy load failure/retry, and loads partial days", async () => {
    // Full 30-day DOM equivalence between entries and compact preview
    const fullView = render(
      <LandingReleaseSection entries={LANDING_RELEASE_ENTRIES} containerClassName="site-container" />,
    )
    const extractHeatmapSnapshot = (root: HTMLElement) => ({
      text: root.querySelector('[data-testid="landing-release-heatmap"]')?.textContent,
      cells: Array.from(root.querySelectorAll('button[data-slot="button"][data-date]')).map((el) => ({
        date: el.getAttribute("data-date"),
        level: el.getAttribute("data-level"),
        aria: el.getAttribute("aria-label"),
        title: el.getAttribute("title"),
      })),
    })
    const fullSnap = extractHeatmapSnapshot(fullView.container)
    fullView.unmount()

    // P1-1: failed lazy chunk load must NOT cause unhandledrejection or deadlock on Loading releases…
    const rejections: unknown[] = []
    const onRejection = (e: PromiseRejectionEvent) => rejections.push(e.reason)
    window.addEventListener("unhandledrejection", onRejection)
    try {
      lazyControl.failNext = true
      const previewView = render(
        <LandingReleaseSection preview={LANDING_RELEASE_PREVIEW} containerClassName="site-container" />,
      )
      expect(extractHeatmapSnapshot(previewView.container)).toEqual(fullSnap)

      // Half-covered day (e.g. 2026-12-27 has 3 releases, only 2 in preview.recent)
      const countByDate = new Map<string, number>()
      for (const e of LANDING_RELEASE_ENTRIES) countByDate.set(e.date, (countByDate.get(e.date) ?? 0) + 1)
      const recentCountByDate = new Map<string, number>()
      for (const e of LANDING_RELEASE_PREVIEW.recent) {
        recentCountByDate.set(e.date, (recentCountByDate.get(e.date) ?? 0) + 1)
      }
      const isPartial = (date: string) => {
        const recentCount = recentCountByDate.get(date) ?? 0
        return recentCount > 0 && recentCount < (countByDate.get(date) ?? 0)
      }
      const partialDate = LANDING_RELEASE_ENTRIES.find((e) => isPartial(e.date))?.date
        ?? LANDING_RELEASE_ENTRIES.find((e) => !recentCountByDate.has(e.date))!.date
      const partialEntries = LANDING_RELEASE_ENTRIES.filter((e) => e.date === partialDate)
      const partialCell = previewView.container.querySelector<HTMLButtonElement>(`button[data-date="${partialDate}"]`)!

      fireEvent.click(partialCell)
      expect(screen.getByText("Loading releases…")).toBeVisible()
      await waitFor(() => {
        expect(screen.getByTestId("landing-release-day-panel")).toHaveTextContent("Couldn't load releases for")
      })
      expect(screen.queryByText("Loading releases…")).toBeNull()
      expect(rejections).toHaveLength(0)

      // Recover and click Try again -> clears failed cache, loads full day entries
      lazyControl.failNext = false
      fireEvent.click(screen.getByTestId("landing-release-retry"))
      expect(screen.getByText("Loading releases…")).toBeVisible()
      await waitFor(() => {
        for (const entry of partialEntries) {
          expect(screen.getByTestId(`landing-release-card-${entry.version}`)).toBeVisible()
        }
      })
      previewView.unmount()
    } finally {
      window.removeEventListener("unhandledrejection", onRejection)
    }

    // Empty preview & omitted preview both render null cleanly
    const emptyPreviewView = render(
      <LandingReleaseSection preview={buildLandingReleasePreview([])} containerClassName="site-container" />,
    )
    expect(emptyPreviewView.container.firstChild).toBeNull()
    const omittedView = render(<LandingReleaseSection containerClassName="site-container" />)
    expect(omittedView.container.firstChild).toBeNull()
  })

  it("renders singular release and active-day copy for a single-release window", () => {
    const singleEntry = LANDING_RELEASE_ENTRIES[0]
    const { container } = render(
      <LandingReleaseSection entries={[singleEntry]} containerClassName="site-container" />,
    )
    const heatmap = screen.getByTestId("landing-release-heatmap")
    expect(heatmap).toHaveTextContent("1release in 30 days")
    expect(heatmap).toHaveTextContent("1 active day")

    const dayCell = container.querySelector<HTMLButtonElement>(`button[data-date="${singleEntry.date}"]`)!
    fireEvent.click(dayCell)
    expect(screen.getByTestId("landing-release-day-panel")).toHaveTextContent("1 release")
  })
})
