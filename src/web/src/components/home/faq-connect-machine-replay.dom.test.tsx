import { describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"
import { clearConnectMachineInlineStyles, createConnectMachineScene } from "./connect-machine-motion"
import FaqConnectMachineReplay from "./faq-connect-machine-replay"

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

describe("FaqConnectMachineReplay", () => {
  it("renders the 4 Connect a machine frames, progresses through states, and clears inline styles", () => {
    render(<FaqConnectMachineReplay active={false} />)
    const figure = screen.getByTestId("faq-connect-machine-replay")
    expect(figure.querySelectorAll('[data-testid="landing-motion-stage"]')).toHaveLength(3)
    expect(figure.querySelector('[aria-label="Copy command"]')).not.toBeNull()
    expect(screen.getByRole("link", { name: "Full tutorials" })).toHaveAttribute("href", "/tutorials")

    const stage = figure.querySelector<HTMLElement>("[inert]")!
    const timeline = createConnectMachineScene(stage, vi.fn())
    try {
      act(() => { timeline.time(6.6, false) })
      expect(stage.dataset.demoAction).toBe("copy-command")
      act(() => { timeline.time(9, false) })
      expect(stage.dataset.demoAction).toBe("paste-command")
      expect(stage.querySelector<HTMLElement>("[data-command-text]")!.style.display).toBe("inline")
      act(() => { timeline.time(10.8, false) })
      expect(stage.querySelector<HTMLElement>("[data-terminal-newline]")!.style.display).toBe("inline")
      act(() => { timeline.time(13, false) })
      expect(stage.dataset.demoAction).toBe("machine-online")
      act(() => { timeline.restart().pause().time(0.1, false) })
      expect(stage.dataset.demoAction).toBe("open-connect")
      expect(stage.querySelector<HTMLElement>("[data-command-text]")!.style.display).toBe("none")

      clearConnectMachineInlineStyles(stage)
      expect(stage.dataset.demoAction).toBeUndefined()
      expect(stage.querySelector<HTMLElement>("[data-command-text]")!.style.display).toBe("")
    } finally {
      timeline.kill()
    }
  })

  it("returns an empty paused timeline when required frames are absent", () => {
    const empty = document.createElement("div")
    const timeline = createConnectMachineScene(empty, vi.fn())
    expect(timeline.paused()).toBe(true)
    clearConnectMachineInlineStyles(empty)
    timeline.kill()
  })
})
