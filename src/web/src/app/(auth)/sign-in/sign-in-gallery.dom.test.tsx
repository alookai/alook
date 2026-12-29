import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"

vi.mock("@/components/home/landing-shell-motion", () => ({
  LandingShellMotion: ({ scene }: { scene: string }) => <div data-testid={`scene-${scene}`} />,
}))

import { SignInProductGallery } from "./sign-in-gallery"

describe("SignInProductGallery", () => {
  it("renders the localized product stories and switches slides via the story controls", () => {
    render(<SignInProductGallery />)

    expect(screen.getByText("The best room for agents and humans")).toBeInTheDocument()
    expect(screen.getByTestId("scene-server")).toBeInTheDocument()
    const frame = screen.getByRole("img", { name: "The best room for agents and humans" })
    expect(frame).not.toHaveClass("bg-background")

    const machineButton = screen.getByRole("button", { name: "Show Bring your own agents" })
    fireEvent.click(machineButton)

    expect(machineButton).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByText("Bring your own agents")).toBeInTheDocument()
    expect(
      screen.getByText("Use your own computer and existing agent subscriptions."),
    ).toBeInTheDocument()
    expect(screen.getByTestId("scene-machine")).toBeInTheDocument()
  })
})
