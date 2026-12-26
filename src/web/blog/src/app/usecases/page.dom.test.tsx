import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@/test/react-dom-harness";
import { useCases } from "@/lib/usecases";
import UseCasesPage from "./page";


describe("Use cases directory", () => {
  it("lists every use case under /usecases and omits empty category tabs", () => {
    const { container } = render(<UseCasesPage />);
    const heading = screen.getByRole("heading", { name: "Team use cases", level: 1 });
    expect(heading).toBeVisible();
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("use cases");
    const introWords = (container.querySelector("header p")?.textContent ?? "").trim().split(/\s+/).filter(Boolean);
    expect(introWords.length).toBeLessThanOrEqual(20);
    expect(container.querySelector('img[src="/blog/multiplayer-ai/alook-demo.png"]')).toBeNull();
    const links = [...container.querySelectorAll('[data-columns="1"] a')].map((link) => link.getAttribute("href"));
    expect(links).toEqual(useCases.map(({ slug }) => `/usecases/${slug}`));

    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent?.trim());
    expect(tabs).not.toContain("Coding");
    const populatedLabels = new Set<string>(useCases.map(({ categoryLabel }) => categoryLabel));
    expect(tabs.slice(1)).toEqual([...tabs.slice(1)].filter((label) => label && populatedLabels.has(label)));
    const cta = screen.getByRole("link", { name: "Start free" });
    expect(cta).toHaveAttribute("href", "/sign-in");
    expect(cta).toHaveAttribute("data-variant", "default");
    expect(cta.closest(".alook-tn")).not.toBeNull();
  });
});
