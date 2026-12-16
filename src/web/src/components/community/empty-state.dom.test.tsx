import { render } from "@testing-library/react"
import { Hash } from "@/components/icons/lucide"
import { beforeAll, describe, expect, it } from "vitest"
import { EmptyState } from "./empty-state"

beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: () => ({
        matches: false,
        media: "",
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    })
  }
})

describe("EmptyState", () => {
  it("renders default layout with decorative icon and optional description", () => {
    const view = render(
      <EmptyState
        icon={Hash}
        label="Nothing new"
        description="Mentions and replies appear here."
      />,
    )
    const root = view.container.querySelector("[data-slot='empty-state']")
    expect(root).not.toBeNull()
    expect(root?.hasAttribute("data-compact")).toBe(false)
    expect(view.getByText("Nothing new")).toBeInTheDocument()
    expect(view.getByText("Mentions and replies appear here.")).toBeInTheDocument()
    expect(view.container.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
    expect(view.container.querySelector("[data-slot='empty-state-action']")).toBeNull()
  })

  it("renders optional action slot and compact variant without breaking defaults", () => {
    const view = render(
      <EmptyState
        icon={Hash}
        label="No channels yet"
        description="Create a channel to get started."
        compact
        action={<button type="button">Create channel</button>}
      />,
    )
    const root = view.container.querySelector("[data-slot='empty-state']")
    expect(root).toHaveAttribute("data-compact", "")
    expect(view.container.querySelector("[data-slot='empty-state-action']")).not.toBeNull()
    expect(view.getByRole("button", { name: "Create channel" })).toBeInTheDocument()
  })
})
