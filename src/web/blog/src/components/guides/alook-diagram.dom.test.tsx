import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { AlookDiagram } from "./alook-diagram";

class ResizeObserverStub {
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();
}

describe("AlookDiagram", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });

  it("renders pure visual nodes, kbd indices, and footer without embedded title chrome", () => {
    render(
      <AlookDiagram
        ariaLabel="Guardrails flow"
        columns={[
          {
            id: "in",
            label: "Input",
            items: [{ id: "pr", label: "Agent PR", sublabel: "AI-written diff", tone: "orange" }],
          },
          {
            id: "check",
            label: "Checks",
            items: [
              { id: "c1", kbd: "01", label: "Plan & Delete First", sublabel: "AGENTS.md" },
            ],
          },
        ]}
        edges={[{ from: "pr", to: "c1", tone: "primary" }]}
        footer="Every PR clears five checks."
      />,
    );

    const figure = screen.getByTestId("alook-diagram");
    expect(figure.getAttribute("data-guide-demo")).toBe("diagram");
    expect(figure.querySelector("h1, h2, h3")).toBeNull();
    expect(screen.getByText("Agent PR")).toBeTruthy();
    expect(screen.getByText("01")).toBeTruthy();
    expect(screen.getByText("Plan & Delete First")).toBeTruthy();
    expect(screen.getByText("Every PR clears five checks.")).toBeTruthy();
  });
});
