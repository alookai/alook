import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@/test/react-dom-harness";
import { stepGuides } from "@/lib/step-guides";
import TutorialsPage from "./page";
describe("Tutorials directory", () => {
  it("links to the independent tutorial without reusing Guides URLs", () => {
    const { container } = render(<TutorialsPage />);
    const heading = screen.getByRole("heading", { name: "Hands-on tutorials", level: 1 });
    expect(heading).toBeVisible();
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("tutorials");
    const introWords = (container.querySelector("header p")?.textContent ?? "").trim().split(/\s+/).filter(Boolean);
    expect(introWords.length).toBeLessThanOrEqual(20);
    expect(container.querySelector('img[src="/blog/multiplayer-ai/alook-demo.png"]')).toBeNull();
    const cta = screen.getByRole("link", { name: "Start free" });
    expect(cta).toHaveAttribute("href", "/sign-in");
    expect(cta).toHaveAttribute("data-variant", "default");
    expect(cta.closest(".alook-tn")).not.toBeNull();
    for (const guide of stepGuides) {
      const link = screen.getByRole("link", { name: new RegExp(guide.title) })
      expect(link).toHaveAttribute("href", `/tutorials/${guide.slug}`)
      expect(link).toHaveClass("stagger-enter")
    }
  });
});
