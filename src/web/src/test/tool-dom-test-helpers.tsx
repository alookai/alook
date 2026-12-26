import type { ComponentProps } from "react"
import { expect, vi } from "vitest"
import { screen } from "@/test/react-dom-harness"

vi.mock("@/components/home/public-site-header", () => ({
  PublicSiteHeader: ({ currentPath }: { currentPath: string }) => (
    <header data-testid="mock-public-header" data-path={currentPath} />
  ),
}))

vi.mock("@/components/home/landing-footer", () => ({
  LandingFooter: () => <footer data-testid="mock-landing-footer" />,
}))

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a href={typeof href === "string" ? href : String(href)} {...props}>
      {children}
    </a>
  ),
}))

export function resetToolDomTestState() {
  window.history.replaceState({}, "", "/")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
}

export function expectSingleRowTablists(expectedCount?: number) {
  const tablists = screen.getAllByRole("tablist")
  if (expectedCount !== undefined) expect(tablists).toHaveLength(expectedCount)
  for (const tablist of tablists) {
    expect(tablist).toHaveClass("w-max", "max-w-none", "flex-nowrap", "overflow-visible")
    expect(tablist).not.toHaveClass("flex-wrap", "overflow-x-auto", "overflow-y-hidden")
    expect(tablist.parentElement).toHaveClass("overflow-x-auto", "scrollbar-none", "py-2", "-my-2")
    expect(tablist.parentElement).not.toHaveClass("sm:py-1", "sm:-my-1")
  }
}

export function expectClosedAdvancedDetails(container: HTMLElement) {
  const advancedDetails = container.querySelector("details")
  expect(advancedDetails).not.toBeNull()
  expect(advancedDetails?.hasAttribute("open")).toBe(false)
  return advancedDetails!
}

export function expectResponsiveComparisonRows(
  container: HTMLElement,
  minRows: number,
  options: { checkTableFixed?: boolean; checkSecondColBreak?: boolean } = {},
) {
  if (options.checkTableFixed) {
    expect(container.querySelector("table")).toHaveClass("sm:table-fixed")
  }
  const rows = container.querySelectorAll("table tbody tr")
  expect(rows.length).toBeGreaterThanOrEqual(minRows)
  for (const row of rows) {
    expect(row).toHaveClass("flex", "flex-col", "sm:table-row")
    expect(row.querySelectorAll("td > span.sm\\:hidden")).toHaveLength(2)
    if (options.checkSecondColBreak) {
      expect(row.querySelectorAll("td")[1]).toHaveClass("sm:wrap-break-word")
    }
  }
}

export function expectToolJsonLd(
  container: HTMLElement,
  options: {
    types?: string[]
    breadcrumbLength?: number
    faqQuestions?: readonly { question: string }[]
  } = {},
) {
  const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
    "@graph": Array<Record<string, unknown>>
  }
  const types = options.types ?? ["WebApplication", "BreadcrumbList", "FAQPage"]
  expect(parsed["@graph"].map((node) => node["@type"])).toEqual(types)
  if (options.breadcrumbLength !== undefined) {
    expect((parsed["@graph"][1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(
      options.breadcrumbLength,
    )
  }
  if (options.faqQuestions) {
    const faqEntities = (parsed["@graph"][2] as { mainEntity: Array<{ name: string }> }).mainEntity
    expect(faqEntities.map((q) => q.name)).toEqual(options.faqQuestions.map((f) => f.question))
  }
}

export function expectEmbedModeHiddenChrome(
  container: HTMLElement,
  options: {
    attributionName?: RegExp
    attributionHref?: string
    hiddenText?: RegExp
    hideStamp?: boolean
  } = {},
) {
  expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
  if (options.hideStamp) {
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toBeNull()
  }
  expect(screen.queryByTestId("mock-public-header")).toBeNull()
  expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
  if (options.hiddenText) {
    expect(screen.queryByText(options.hiddenText)).toBeNull()
  }
  if (options.attributionName && options.attributionHref) {
    expect(screen.getByRole("link", { name: options.attributionName })).toHaveAttribute(
      "href",
      options.attributionHref,
    )
  }
}
