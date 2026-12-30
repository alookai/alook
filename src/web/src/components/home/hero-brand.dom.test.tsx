import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/react-dom-harness";

vi.mock("@gsap/react", () => ({ useGSAP: vi.fn() }));
vi.mock("gsap", () => ({ default: { registerPlugin: vi.fn() } }));
vi.mock("@/components/brand/typewriter-visual", () => ({ TypewriterVisual: ({ onPaperSettled, frontFacing }: { onPaperSettled?: () => void; frontFacing?: boolean }) => <button data-front-facing={frontFacing} onClick={onPaperSettled}>Finish paper</button> }));

import { HeroSection } from "./hero-section";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("reveals the home-logo faces over the combined hero brand and restores them on leave", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  render(<HeroSection isLoggedIn={false} showCommunityLinks={false} />);
  const brand = screen.getByRole("link", { name: "Alook home" });
  const logo = screen.getByRole("img", { name: "Alook" });
  expect(logo.parentElement).toBe(brand);
  expect(brand.textContent).toBe("Alook");
  const wordmark = brand.querySelector("span");
  expect(wordmark).not.toBeNull();
  expect(wordmark?.style.fontFamily).toBe("var(--font-brand)");
  expect(wordmark?.style.color).toBe("var(--tn-blue, #3d67a8)");
  fireEvent.pointerEnter(brand);
  expect(logo.getAttribute("data-state")).toBe("reveal");
  fireEvent.pointerLeave(brand);
  expect(logo.getAttribute("data-state")).toBe("default");
  fireEvent.focus(brand);
  expect(logo.getAttribute("data-state")).toBe("reveal");
});


it("signals hero readiness after only its own images settle", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
  const ready = vi.fn();
  render(<><img src="below-hero.png" alt="Outside hero" /><HeroSection isLoggedIn={false} onReady={ready} backgroundDecoration={<><img src="hero-a.png" alt="Hero A" /><img src="hero-b.png" alt="Hero B" /></>} /></>);
  fireEvent.click(screen.getByRole("button", { name: "Finish paper" }));
  expect(ready).not.toHaveBeenCalled();
  fireEvent.load(screen.getByAltText("Outside hero"));
  expect(ready).not.toHaveBeenCalled();
  fireEvent.load(screen.getByAltText("Hero A"));
  expect(ready).not.toHaveBeenCalled();
  fireEvent.load(screen.getByAltText("Hero B"));
  expect(ready).toHaveBeenCalledTimes(1);
});

it("does not wait for window load when hero images are cached", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  const ready = vi.fn();
  render(<HeroSection isLoggedIn={false} onReady={ready} backgroundDecoration={<img src="cached-hero.png" alt="Cached hero" />} />);
  expect(ready).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Finish paper" }));
  expect(ready).toHaveBeenCalledTimes(1);
});

it("releases the scheduler on a failed hero image and removes pending handlers on unmount", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
  const ready = vi.fn();
  const view = render(<HeroSection isLoggedIn={false} onReady={ready} backgroundDecoration={<img src="hero.png" alt="Hero" />} />);
  fireEvent.click(screen.getByRole("button", { name: "Finish paper" }));
  const image = screen.getByAltText("Hero");
  fireEvent.error(image);
  expect(ready).toHaveBeenCalledTimes(1);
  fireEvent.load(image);
  expect(ready).toHaveBeenCalledTimes(1);
  view.unmount();
  fireEvent.load(image);
  expect(ready).toHaveBeenCalledTimes(1);
});


it.each([false, true])("turns the homepage machine toward a hovered primary CTA with logged-in=%s", (isLoggedIn) => {
  render(<HeroSection isLoggedIn={isLoggedIn} typewriterInteraction="hover" showCommunityLinks={false} />);
  const machine = screen.getByRole("button", { name: "Finish paper" });
  const primary = screen.getByRole("link", { name: isLoggedIn ? "Open app" : "Get started" });
  expect(machine).toHaveAttribute("data-front-facing", "false");
  fireEvent.mouseEnter(primary);
  expect(machine).toHaveAttribute("data-front-facing", "true");
  fireEvent.mouseLeave(primary);
  expect(machine).toHaveAttribute("data-front-facing", "false");
});

it("renders the trust strip directly inside the hero CTA row when provided", () => {
  const trustStrip = "Keep your existing Claude Code, Codex & Cursor · Runs locally on your machine · Free to start";
  render(<HeroSection isLoggedIn={false} desktopSplit showCommunityLinks={false} ctaFootnote={trustStrip} />);
  const note = screen.getByText(trustStrip);
  expect(note).toBeVisible();
  expect(note.closest(".hero-ctas")).not.toBeNull();
});

it("signals hero readiness immediately when artwork decoration only has incomplete lazy images", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
  const ready = vi.fn();
  render(
    <HeroSection
      isLoggedIn={false}
      onReady={ready}
      artworkDecoration={<img src="flurry-avatar.png" alt="Lazy decoration" loading="lazy" />}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Finish paper" }));
  expect(ready).toHaveBeenCalledTimes(1);
});

it("signals hero readiness immediately when eager hero images are inside display-none or hidden wrappers", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
  const ready = vi.fn();
  render(
    <HeroSection
      isLoggedIn={false}
      onReady={ready}
      artworkDecoration={(
        <>
          <div style={{ display: "none" }}>
            <img src="mobile-hidden.png" alt="Display none hero" />
          </div>
          <div hidden>
            <img src="attr-hidden.png" alt="Hidden hero" />
          </div>
        </>
      )}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Finish paper" }));
  expect(ready).toHaveBeenCalledTimes(1);
});

it("still waits for visible eager hero images while skipping lazy and hidden images", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
  const ready = vi.fn();
  render(
    <HeroSection
      isLoggedIn={false}
      onReady={ready}
      backgroundDecoration={<img src="visible-hero.png" alt="Visible eager hero" />}
      artworkDecoration={(
        <>
          <img src="lazy-hero.png" alt="Lazy hero" loading="lazy" />
          <div style={{ display: "none" }}>
            <img src="hidden-hero.png" alt="Hidden hero" />
          </div>
        </>
      )}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Finish paper" }));
  expect(ready).not.toHaveBeenCalled();
  fireEvent.load(screen.getByAltText("Visible eager hero"));
  expect(ready).toHaveBeenCalledTimes(1);
});
