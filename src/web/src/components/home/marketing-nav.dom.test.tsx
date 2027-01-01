import React, { type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/test/react-dom-harness";

vi.mock("next/link", () => ({
  default: ({ prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) =>
    <a {...props} data-prefetch={prefetch === false ? "disabled" : "auto"} />,
}));
vi.mock("@/lib/analytics", () => ({ trackLandingCtaClicked: vi.fn(), trackGithubOutboundClicked: vi.fn() }));

import { MarketingNav } from "./marketing-nav";

afterEach(() => vi.restoreAllMocks());

function prefetchLinks(container: HTMLElement) {
  const links = container.querySelectorAll("[data-prefetch]");
  expect(links.length).toBeGreaterThan(0);
  return links;
}

it("defers route prefetch until the homepage navigation is revealed via IntersectionObserver with zero mount layout reads", () => {
  const observed: Element[] = [];
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe(element: Element) { observed.push(element); }
    disconnect() {}
  });
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  const { container } = render(<><section className="hero-section" data-testid="foreign-hero" /><div className="landing"><section className="hero-section" data-testid="owned-hero" /><MarketingNav isLoggedIn={false} revealAfterHero collapseLinksOnMobile /></div></>);
  expect(rectSpy).not.toHaveBeenCalled();
  expect(observed).toEqual([screen.getByTestId("owned-hero")]);
  for (const link of prefetchLinks(container)) expect(link).toHaveAttribute("data-prefetch", "disabled");
  expect(screen.getAllByRole("link", { name: "Pricing" })[0]).toHaveAttribute("href", "/pricing");

  act(() => notify([{ isIntersecting: false, boundingClientRect: { bottom: -1 } as DOMRectReadOnly } as IntersectionObserverEntry], {} as IntersectionObserver));
  for (const link of prefetchLinks(container)) expect(link).toHaveAttribute("data-prefetch", "auto");

  act(() => notify([{ isIntersecting: true, boundingClientRect: { bottom: 100 } as DOMRectReadOnly } as IntersectionObserverEntry], {} as IntersectionObserver));
  for (const link of prefetchLinks(container)) expect(link).toHaveAttribute("data-prefetch", "disabled");
  vi.unstubAllGlobals();
});

it("preserves default prefetch outside the homepage reveal behavior", () => {
  const { container } = render(<MarketingNav isLoggedIn={false} />);
  expect(screen.getByRole("link", { name: /^Pricing$/ })).toHaveAttribute("href", "/pricing");
  for (const link of prefetchLinks(container)) expect(link).toHaveAttribute("data-prefetch", "auto");
});

it("defers sticky subpage route prefetch until pointer or keyboard interaction", () => {
  const { container } = render(<MarketingNav isLoggedIn={false} sticky currentPath="/pricing" ariaLabel="Site navigation" />);
  for (const link of prefetchLinks(container)) expect(link).toHaveAttribute("data-prefetch", "disabled");

  fireEvent.pointerEnter(screen.getByRole("navigation", { name: "Site navigation" }));
  for (const link of prefetchLinks(container)) expect(link).toHaveAttribute("data-prefetch", "auto");
});

it.each(["touch", "mouse"])("dismisses mobile navigation on an outside %s pointer without swallowing inside interaction", (pointerType) => {
  const { container } = render(<><button>Outside</button><MarketingNav isLoggedIn={false} collapseLinksOnMobile /></>);
  const summary = screen.getByLabelText("Open navigation menu");
  const menu = container.querySelector("details")!;
  fireEvent.click(summary);
  expect(menu.open).toBe(true);
  fireEvent.pointerDown(menu.querySelector("a")!, { pointerType });
  expect(menu.open).toBe(true);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }), { pointerType });
  expect(menu.open).toBe(false);
  fireEvent.click(summary);
  expect(menu.open).toBe(true);
  fireEvent.pointerDown(document.body, { pointerType });
  expect(menu.open).toBe(false);
});

it("closes mobile navigation with Escape and restores its disclosure focus", () => {
  const { container } = render(<MarketingNav isLoggedIn={false} collapseLinksOnMobile />);
  const summary = screen.getByLabelText("Open navigation menu");
  const menu = container.querySelector("details")!;
  fireEvent.click(summary);
  expect(menu.open).toBe(true);
  menu.querySelector("a")!.focus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(menu.open).toBe(false);
  expect(summary).toHaveFocus();
});

it("keeps sticky subpage navigation single-row and collapses links into the ellipsis menu below lg", () => {
  const { container } = render(<MarketingNav isLoggedIn={false} sticky currentPath="/pricing" ariaLabel="Site navigation" />);
  const brand = screen.getByRole("link", { name: "Alook home" });
  expect(brand).toHaveAttribute("data-slot", "brand-logo");
  expect(brand).toHaveClass("shrink-0", "whitespace-nowrap");
  expect(brand).toHaveTextContent("Alook");
  expect(brand.querySelector('img[src="/alook.svg"]')).toHaveAttribute("alt", "");
  const outer = brand.parentElement!;
  expect(outer).not.toHaveClass("max-lg:flex-wrap", "max-sm:flex-wrap");

  const inlineLinks = Array.from(container.querySelectorAll("a.marketing-site-link"));
  expect(inlineLinks.map((link) => link.textContent)).toEqual(["Use Cases", "Download", "Pricing", "Blog", "Contact"]);
  for (const link of inlineLinks) {
    expect(link).toHaveClass("hidden", "lg:block");
  }
  expect(inlineLinks.find((link) => link.textContent === "Pricing")).toHaveAttribute("aria-current", "page");

  const menu = container.querySelector("details")!;
  expect(menu).toHaveClass("lg:hidden");
  const menuLinks = Array.from(menu.querySelectorAll("a.marketing-mobile-site-link"));
  expect(menuLinks.map((link) => link.textContent)).toEqual(["Use Cases", "Download", "Pricing", "Blog", "Contact"]);
  expect(menuLinks.find((link) => link.textContent === "Pricing")).toHaveAttribute("aria-current", "page");

  const summary = screen.getByLabelText("Open navigation menu");
  fireEvent.click(summary);
  expect(menu.open).toBe(true);
  fireEvent.click(menuLinks.find((link) => link.textContent === "Download")!);
  expect(menu.open).toBe(false);
});

it("keeps landing collapse-nav links in the disclosure menu below lg to prevent tablet brand overlap", () => {
  const { container } = render(<MarketingNav isLoggedIn={false} collapseLinksOnMobile />);
  expect(screen.getByRole("link", { name: "Alook home" })).toHaveClass("shrink-0");
  const inlineUseCases = container.querySelector("a.marketing-site-link")!;
  expect(inlineUseCases).toHaveClass("hidden", "lg:block");
  expect(container.querySelector("details")).toHaveClass("lg:hidden");
});

it("falls back to the default App CTA label for signed-in visitors when ctaLabel is omitted", () => {
  render(<MarketingNav isLoggedIn />);
  const appLink = screen.getByRole("link", { name: "App" });
  expect(appLink).toHaveAttribute("href", "/c/me");
});

it("renders the shared language switcher button beside the theme toggle", () => {
  render(<MarketingNav isLoggedIn={false} sticky />);
  const langButton = screen.getByRole("button", { name: "Language" });
  expect(langButton).toHaveAttribute("data-alook-language-trigger", "");
});

it("closes an open language menu automatically when revealAfterHero hides the nav", async () => {
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe() {}
    disconnect() {}
  });
  try {
    render(
      <div className="landing">
        <section className="hero-section" />
        <MarketingNav isLoggedIn={false} revealAfterHero collapseLinksOnMobile />
      </div>,
    );
    act(() => notify(
      [{ isIntersecting: false, boundingClientRect: { bottom: -1 } as DOMRectReadOnly } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    ));
    const langButton = screen.getByRole("button", { name: "Language" });
    fireEvent.click(langButton);
    await screen.findByRole("radiogroup");

    act(() => notify(
      [{ isIntersecting: true, boundingClientRect: { bottom: 100 } as DOMRectReadOnly } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    ));
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(langButton).toHaveAttribute("aria-expanded", "false");
  } finally {
    vi.unstubAllGlobals();
  }
});
