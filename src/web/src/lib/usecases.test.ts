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
    expect(useCases).toHaveLength(22)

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
})
