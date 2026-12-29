import { Suspense } from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import LandingFeatureScene from "./landing-feature-scene"

vi.mock("./landing-shell-motion", () => ({
  LandingShellMotion: ({ scene }: { scene: string }) => <div data-testid={`mock-motion-${scene}`} />,
}))

vi.mock("./landing-profile-content", () => ({
  default: () => <div data-testid="mock-profile-card" />,
}))

vi.mock("./landing-reach-motion", () => ({
  LandingReachMotion: () => <div data-testid="mock-reach-motion" />,
}))

describe("LandingFeatureScene", () => {
  it("renders continuity timeline aria-label and ownership runtime badge links from Paraglide messages", async () => {
    const { rerender } = render(
      <Suspense fallback={null}>
        <LandingFeatureScene feature="continuity" />
      </Suspense>,
    )
    expect(
      await screen.findByRole("img", {
        name: "Alli follows one request through a DM, Studio, and Home",
      }),
    ).toBeVisible()

    rerender(
      <Suspense fallback={null}>
        <LandingFeatureScene feature="ownership" />
      </Suspense>,
    )
    expect(await screen.findByTestId("landing-runtime-badges")).toHaveAttribute(
      "aria-label",
      "Supported local AI agents",
    )
    expect(screen.getByRole("link", { name: "Claude Code agent integration" })).toHaveAttribute(
      "href",
      "/agents/claude-code",
    )
  })
})
