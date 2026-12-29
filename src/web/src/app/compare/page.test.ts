import { describe, expect, it, vi } from "vitest"
import { COMPARE_PAGES } from "@/lib/compare"

const notFoundMock = vi.hoisted(() => vi.fn(() => {
  throw new Error("NEXT_NOT_FOUND")
}))

vi.mock("next/navigation", () => ({ notFound: notFoundMock }))
vi.mock("@/components/compare/compare-hub-view", () => ({
  CompareHubView: () => "compare-hub-view",
}))
vi.mock("@/components/compare/compare-detail-view", () => ({
  CompareDetailView: ({ page }: { page: { slug: string } }) => page.slug,
}))

import ComparePage, { metadata as hubMetadata } from "./page"
import CompareDetailPage, {
  generateMetadata as generateDetailMetadata,
  generateStaticParams,
} from "./[slug]/page"

describe("/compare and /compare/[slug] routes", () => {
  it("exports canonical hub metadata and renders CompareHubView", () => {
    expect(hubMetadata.title).toEqual({
      absolute: "Alook vs. Other AI Agents — Honest Comparisons",
    })
    expect(hubMetadata.alternates?.canonical).toBe("https://alook.ai/compare")
    expect(ComparePage()).toBeDefined()
  })

  it("generates static params, detail metadata, and 404s unknown slugs", async () => {
    expect(generateStaticParams()).toEqual(
      COMPARE_PAGES.map(({ slug }) => ({ slug })),
    )

    const myclawMeta = await generateDetailMetadata({
      params: Promise.resolve({ slug: "alook-vs-myclaw" }),
    })
    expect(myclawMeta.title).toEqual({
      absolute: "Alook vs MyClaw — Which AI Agent Workspace Fits You?",
    })
    expect(myclawMeta.alternates?.canonical).toBe("https://alook.ai/compare/alook-vs-myclaw")
    expect(myclawMeta.alternates?.types?.["text/markdown"]).toBe("/compare/alook-vs-myclaw.md")

    expect(
      await generateDetailMetadata({ params: Promise.resolve({ slug: "unknown" }) }),
    ).toEqual({})

    expect(
      await CompareDetailPage({ params: Promise.resolve({ slug: "alook-vs-myclaw" }) }),
    ).toBeDefined()

    await expect(
      CompareDetailPage({ params: Promise.resolve({ slug: "unknown" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND")
    expect(notFoundMock).toHaveBeenCalledTimes(1)
  })
})
