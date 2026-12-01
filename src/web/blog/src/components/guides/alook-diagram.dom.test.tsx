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

  it("scales proportionally on narrow mobile viewports instead of hiding SVG arrows", () => {
    const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 335,
    });
    try {
      render(
        <AlookDiagram
          ariaLabel="Mobile scaling test"
          columns={[
            { id: "a", items: [{ id: "n1", label: "Left" }] },
            { id: "b", items: [{ id: "n2", label: "Right" }] },
          ]}
          edges={[{ from: "n1", to: "n2", tone: "primary" }]}
        />,
      );

      const figure = screen.getByTestId("alook-diagram");
      const viewport = figure.querySelector<HTMLElement>("[data-diagram-scale]");
      expect(viewport?.dataset.diagramScale).toBe("0.500");
      const stage = viewport?.firstElementChild as HTMLElement | null;
      expect(stage?.style.width).toBe("670px");
      expect(stage?.style.transform).toBe("scale(0.5)");
      expect(figure.querySelector("svg")).not.toBeNull();
    } finally {
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });
});
