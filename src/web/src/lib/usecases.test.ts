import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  MAX_HOMEPAGE_USE_CASES,
  USE_CASE_BUBBLES,
  selectMatchingUseCases,
  useCases,
  type UseCaseBubbleId,
} from "./usecases"

describe("usecases bubble matching", () => {
  it("gives every use case concise card copy and valid topic bubble tags", () => {
    const validBubbleIds = new Set<UseCaseBubbleId>(USE_CASE_BUBBLES.map((bubble) => bubble.id))
    expect(USE_CASE_BUBBLES).toHaveLength(9)
    expect(useCases).toHaveLength(27)

    for (const useCase of useCases) {
      expect(useCase.cardTitle.trim().length).toBeGreaterThan(0)
      expect(useCase.cardSummary.trim().length).toBeGreaterThan(0)
      expect(useCase.bubbles.length).toBeGreaterThan(0)
      for (const bubbleId of useCase.bubbles) {
        expect(validBubbleIds.has(bubbleId)).toBe(true)
      }
    }
  })

  it("returns curated defaults when zero bubbles are selected", () => {
    const result = selectMatchingUseCases([])
    expect(result.isFiltered).toBe(false)
    expect(result.totalMatches).toBe(useCases.length)
    expect(result.items).toHaveLength(MAX_HOMEPAGE_USE_CASES)
    expect(new Set(result.items.map((item) => item.slug)).size).toBe(MAX_HOMEPAGE_USE_CASES)

    const capped = selectMatchingUseCases([], 3)
    expect(capped.items).toHaveLength(3)
    expect(capped.isFiltered).toBe(false)
  })

  it("returns at least 3 and at most 5 matching items for every single bubble", () => {
    for (const bubble of USE_CASE_BUBBLES) {
      const result = selectMatchingUseCases([bubble.id])
      expect(result.isFiltered).toBe(true)
      expect(result.items.length).toBeGreaterThanOrEqual(3)
      expect(result.items.length).toBeLessThanOrEqual(MAX_HOMEPAGE_USE_CASES)
      expect(result.totalMatches).toBeGreaterThanOrEqual(result.items.length)
      for (const item of result.items) {
        expect(item.bubbles).toContain(bubble.id)
      }
    }
  })

  it("ranks higher multi-bubble overlap ahead of single-bubble matches", () => {
    const selected: readonly UseCaseBubbleId[] = ["coding", "automation", "teamwork"]
    const selectedSet = new Set<UseCaseBubbleId>(selected)
    const result = selectMatchingUseCases(selected)

    expect(result.isFiltered).toBe(true)
    expect(result.items).toHaveLength(MAX_HOMEPAGE_USE_CASES)

    const overlaps = result.items.map(
      (item) => item.bubbles.filter((bubble) => selectedSet.has(bubble)).length,
    )
    expect(overlaps[0]).toBe(3)
    for (let i = 1; i < overlaps.length; i += 1) {
      expect(overlaps[i - 1]).toBeGreaterThanOrEqual(overlaps[i]!)
    }
  })

  it("guarantees the most recently tapped bubble appears in the top 5", () => {
    const baseSelection: readonly UseCaseBubbleId[] = ["coding", "automation", "build-a-startup"]
    for (const latest of USE_CASE_BUBBLES) {
      if (baseSelection.includes(latest.id)) continue
      const result = selectMatchingUseCases([...baseSelection, latest.id])
      expect(result.items).toHaveLength(MAX_HOMEPAGE_USE_CASES)
      expect(result.items.some((item) => item.bubbles.includes(latest.id))).toBe(true)
    }

    // Even under a strict top-2 cap where earlier bubbles saturate higher overlap,
    // the latest-tapped bubble replaces the final slot so every tap gives visible feedback.
    const tightCap = selectMatchingUseCases(["coding", "automation", "teamwork", "run-a-community"], 2)
    expect(tightCap.items).toHaveLength(2)
    expect(tightCap.items.some((item) => item.bubbles.includes("run-a-community"))).toBe(true)
  })

  it("caps returned items at MAX_HOMEPAGE_USE_CASES even when all 9 bubbles are selected", () => {
    const allBubbles = USE_CASE_BUBBLES.map((bubble) => bubble.id)
    const result = selectMatchingUseCases(allBubbles)

    expect(result.isFiltered).toBe(true)
    expect(result.items.length).toBeLessThanOrEqual(MAX_HOMEPAGE_USE_CASES)
    expect(result.items).toHaveLength(MAX_HOMEPAGE_USE_CASES)
    expect(result.totalMatches).toBe(useCases.length)
  })

  it("covers all 84 three-bubble combinations with at least one multi-bubble match", () => {
    const bubbleIds = USE_CASE_BUBBLES.map((bubble) => bubble.id)
    let tripleCount = 0
    const weakTriples: Array<readonly [UseCaseBubbleId, UseCaseBubbleId, UseCaseBubbleId]> = []

    for (let i = 0; i < bubbleIds.length; i += 1) {
      for (let j = i + 1; j < bubbleIds.length; j += 1) {
        for (let k = j + 1; k < bubbleIds.length; k += 1) {
          tripleCount += 1
          const triple = [bubbleIds[i]!, bubbleIds[j]!, bubbleIds[k]!] as const
          const tripleSet = new Set<UseCaseBubbleId>(triple)
          const result = selectMatchingUseCases(triple, MAX_HOMEPAGE_USE_CASES)
          const maxOverlap = Math.max(
            0,
            ...result.items.map(
              (item) => item.bubbles.filter((bubble) => tripleSet.has(bubble)).length,
            ),
          )
          if (maxOverlap < 2) weakTriples.push(triple)
        }
      }
    }

    expect(tripleCount).toBe(84)
    expect(weakTriples).toEqual([])
  })

  it("ships an MDX article and hero WebP file for every declared use case", () => {
    const webRoot = resolve(process.cwd(), "src/web/blog")
    const blogRoot = existsSync(webRoot) ? webRoot : resolve(process.cwd(), "blog")

    for (const useCase of useCases) {
      const mdxPath = resolve(blogRoot, "src/usecases", `${useCase.slug}.mdx`)
      const imagePath = resolve(blogRoot, "public", useCase.image.replace(/^\//, ""))
      expect(existsSync(mdxPath), `missing MDX for ${useCase.slug}: ${mdxPath}`).toBe(true)
      expect(existsSync(imagePath), `missing hero image for ${useCase.slug}: ${imagePath}`).toBe(true)
    }
  })
})
