import { describe, expect, it, vi } from "vitest"
import { GET as getSolutionsMd } from "@/app/solutions.md/route"

vi.mock("@/components/solutions/solutions-hub-view", () => ({
  SolutionsHubView: () => "solutions-hub-view",
}))

import SolutionsPage, { metadata } from "./page"

describe("/solutions route and /solutions.md mirror", () => {
  it("exports concise canonical metadata with markdown alternate and renders SolutionsHubView", () => {
    expect(metadata.title).toEqual({
      absolute: "Alook Solutions — Shared Rooms for Teams and Local AI",
    })
    expect((metadata.title as { absolute: string }).absolute.length).toBeLessThanOrEqual(60)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/solutions")
    expect(metadata.alternates?.types?.["text/markdown"]).toBe("/solutions.md")
    expect(SolutionsPage()).toBeDefined()
  })

  it("serves /solutions.md with canonical Link header and all 6 solution URLs", async () => {
    const res = getSolutionsMd()
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
    expect(res.headers.get("Link")).toBe('<https://alook.ai/solutions>; rel="canonical"')

    const body = await res.text()
    expect(body).toContain("# Alook Solutions — Shared Rooms for Teams and Local AI")
    for (const slug of [
      "multiplayer-ai",
      "ai-team-chat",
      "chatgpt-group-chat",
      "claude-group-chat",
      "discord-alternative",
      "slack-alternative",
    ]) {
      expect(body).toContain(`https://alook.ai/${slug}`)
      expect(body).toContain(`https://alook.ai/${slug}.md`)
    }
  })
})
