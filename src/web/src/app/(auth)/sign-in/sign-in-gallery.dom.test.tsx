import { auth_gallery_provider_description } from "#paraglide/messages/auth_gallery_provider_description"
import { auth_gallery_provider_label } from "#paraglide/messages/auth_gallery_provider_label"
import { auth_gallery_server_label } from "#paraglide/messages/auth_gallery_server_label"
import { auth_gallery_show_aria } from "#paraglide/messages/auth_gallery_show_aria"
import { auth_gallery_spaces_description } from "#paraglide/messages/auth_gallery_spaces_description"
import { home_gallery_spaces } from "#paraglide/messages/home_gallery_spaces"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"

vi.mock("@/components/home/landing-shell-motion", () => ({
  LandingShellMotion: ({ scene }: { scene: string }) => <div data-testid={`scene-${scene}`} />,
}))

import { SignInProductGallery } from "./sign-in-gallery"

describe("SignInProductGallery", () => {
  afterEach(() => {
    setLocale("en")
  })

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

  it("updates every gallery slide label and description dynamically after locale changes", () => {
    setLocale("zh-CN")
    render(<SignInProductGallery />)

    expect(screen.getByText(auth_gallery_server_label())).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole("button", { name: auth_gallery_show_aria({ label: home_gallery_spaces() }) }),
    )
    expect(screen.getByText(auth_gallery_spaces_description())).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole("button", { name: auth_gallery_show_aria({ label: auth_gallery_provider_label() }) }),
    )
    expect(screen.getByText(auth_gallery_provider_description())).toBeInTheDocument()
  })
})
