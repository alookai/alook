import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { Alert } from "./alert"
import { Button } from "./button"

describe("Alert", () => {
  it("renders error variant with calm neutral surface and role=alert", () => {
    const view = render(<Alert variant="error">Couldn&apos;t save changes.</Alert>)
    const alert = view.getByRole("alert")
    expect(alert).toHaveAttribute("data-slot", "alert")
    expect(alert).toHaveAttribute("data-variant", "error")
    expect(alert).toHaveClass("bg-muted/30")
    expect(alert).not.toHaveClass("bg-destructive/10")
    expect(alert).toHaveTextContent("Couldn't save changes.")
    expect(alert.querySelector("svg")).not.toBeNull()
  })

  it("renders warning variant with role=status and warning token styling", () => {
    const view = render(
      <Alert variant="warning" compact title="No AI agents found">
        Install Claude Code, then restart Alook.
      </Alert>,
    )
    const status = view.getByRole("status")
    expect(status).toHaveAttribute("data-variant", "warning")
    expect(status).toHaveClass("border-warning/30", "bg-warning/5", "px-2.5", "py-2", "text-xs")
    expect(status).toHaveTextContent("No AI agents found")
    expect(status).toHaveTextContent("Install Claude Code, then restart Alook.")
  })

  it("renders default variant, optional action slot, custom icon/no-icon, and role override", () => {
    const onRetry = vi.fn()
    const view = render(
      <Alert
        role="alert"
        icon={false}
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            <span>Try again</span>
          </Button>
        }
      >
        Connection paused.
      </Alert>,
    )
    const alert = view.getByRole("alert")
    expect(alert.querySelector("svg")).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Try again" }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it("supports title-only alerts and role={false} for non-live banners", () => {
    const view = render(<Alert variant="warning" role={false} title="Offline mode" />)
    const el = view.container.querySelector('[data-slot="alert"]')!
    expect(el).not.toHaveAttribute("role")
    expect(el).toHaveTextContent("Offline mode")
  })
})
