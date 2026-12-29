import { describe, expect, it, vi } from "vitest"
import { AGENT_RUNTIME_PAGES } from "@/lib/agents"

const notFoundMock = vi.hoisted(() => vi.fn(() => {
  throw new Error("NEXT_NOT_FOUND")
}))

vi.mock("next/navigation", () => ({ notFound: notFoundMock }))
vi.mock("@/components/agents/agents-hub-view", () => ({
  AgentsHubView: () => "agents-hub-view",
}))
vi.mock("@/components/agents/agent-detail-view", () => ({
  AgentDetailView: ({ agent }: { agent: { slug: string } }) => agent.slug,
}))

import AgentsPage, { metadata as hubMetadata } from "./page"
import AgentDetailPage, {
  generateMetadata as generateDetailMetadata,
  generateStaticParams,
} from "./[slug]/page"

describe("/agents and /agents/[slug] routes", () => {
  it("exports canonical hub metadata and renders AgentsHubView", () => {
    expect(hubMetadata.title).toEqual({
      absolute: "Supported AI Agents — Connect Local Runtimes to Alook",
    })
    expect(hubMetadata.alternates?.canonical).toBe("https://alook.ai/agents")
    expect(AgentsPage()).toBeDefined()
  })

  it("generates static params, detail metadata, and 404s unknown slugs", async () => {
    expect(generateStaticParams()).toEqual(
      AGENT_RUNTIME_PAGES.map(({ slug }) => ({ slug })),
    )

    const claudeMeta = await generateDetailMetadata({
      params: Promise.resolve({ slug: "claude-code" }),
    })
    expect(claudeMeta.title).toEqual({
      absolute: "Claude Code in Alook — Local Multi-Agent Collaboration",
    })
    expect(claudeMeta.alternates?.canonical).toBe("https://alook.ai/agents/claude-code")
    expect(claudeMeta.alternates?.types?.["text/markdown"]).toBe("/agents/claude-code.md")

    expect(
      await generateDetailMetadata({ params: Promise.resolve({ slug: "unknown" }) }),
    ).toEqual({})

    expect(
      await AgentDetailPage({ params: Promise.resolve({ slug: "claude-code" }) }),
    ).toBeDefined()

    await expect(
      AgentDetailPage({ params: Promise.resolve({ slug: "unknown" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND")
    expect(notFoundMock).toHaveBeenCalledTimes(1)
  })
})
