import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { render, waitFor } from "@/test/react-dom-harness";

vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("next/navigation", () => ({ usePathname: () => location.pathname }));

import { ThemeColorSync, syncThemeColorToVisibleBackground } from "./theme-color-sync";
import {
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  invalidateThemeColorCache,
} from "@/lib/theme/registry-core";
import {
  holdThemeSwitchGuardForTransition,
  releaseThemeSwitchGuardForTransition,
  resetThemeSwitchGuardForTest,
} from "@/lib/theme/theme-switch-guard";

const publicationListeners: EventListener[] = [];

afterEach(() => {
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove());
  document.getElementById("alook-brand-cjk-font")?.remove();
  document.documentElement.lang = "";
  document.documentElement.style.backgroundColor = "";
  document.body.style.backgroundColor = "";
  document.body.style.removeProperty("--app-edge-fade-color");
  for (const listener of publicationListeners.splice(0)) {
    window.removeEventListener("alook:theme-color-change", listener);
  }
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
});

function surfaces() {
  return render(<div data-slot="community-shell-root">
    <div style={{ backgroundColor: "rgb(250, 246, 238)" }}>
      <div data-testid="list" data-community-mobile-surface="list" />
    </div>
    <div style={{ backgroundColor: "rgb(255, 253, 248)" }}>
      <div data-testid="detail" hidden />
    </div>
    <ThemeColorSync />
  </div>);
}

const color = () => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content;
const edgeColor = () => document.body.style.getPropertyValue("--app-edge-fade-color");

it("publishes startup paint and returns to the normal surface when startup ends", async () => {
  history.replaceState(null, "", "/c");
  document.body.style.backgroundColor = "rgb(224, 213, 192)";
  const { getByTestId } = render(<>
    <div data-testid="startup" data-community-startup-frame="">
      <div data-slot="community-frame-paint" style={{ backgroundColor: "rgb(250, 246, 238)" }} />
    </div>
    <div data-slot="community-shell-root">
      <div data-community-mobile-surface="list" style={{ backgroundColor: "rgb(255, 253, 248)" }} />
    </div>
    <ThemeColorSync />
  </>);
  await waitFor(() => expect(color()).toBe("rgb(250, 246, 238)"));
  expect(edgeColor()).toBe("rgb(250, 246, 238)");
  getByTestId("startup").removeAttribute("data-community-startup-frame");
  await waitFor(() => expect(color()).toBe("rgb(255, 253, 248)"));
  expect(edgeColor()).toBe("rgb(255, 253, 248)");
});

it("publishes list → retained chat → list without requiring a route or theme change", async () => {
  history.replaceState(null, "", "/c/channels/qa/general");
  document.body.style.backgroundColor = "rgb(224, 213, 192)";
  const { getByTestId } = surfaces();
  await waitFor(() => expect(color()).toBe("rgb(250, 246, 238)"));
  expect(edgeColor()).toBe("rgb(250, 246, 238)");
  const list = getByTestId("list");
  const detail = getByTestId("detail");
  list.removeAttribute("data-community-mobile-surface");
  list.hidden = true;
  detail.hidden = false;
  detail.dataset.communityMobileSurface = "detail";
  await waitFor(() => expect(color()).toBe("rgb(255, 253, 248)"));
  expect(edgeColor()).toBe("rgb(255, 253, 248)");
  detail.parentElement!.style.backgroundColor = "rgb(0, 0, 0)";
  syncThemeColorToVisibleBackground();
  expect(color()).toBe("rgb(0, 0, 0)");
  expect(edgeColor()).toBe("rgb(0, 0, 0)");
  detail.removeAttribute("data-community-mobile-surface");
  detail.hidden = true;
  list.hidden = false;
  list.dataset.communityMobileSurface = "list";
  await waitFor(() => expect(color()).toBe("rgb(250, 246, 238)"));
  expect(edgeColor()).toBe("rgb(250, 246, 238)");
});

it.each(["/", "/signin"])("ignores an embedded mobile community surface on %s", async (path) => {
  history.replaceState(null, "", path);
  document.body.style.backgroundColor = "rgb(224, 213, 192)";
  surfaces();
  await waitFor(() => expect(color()).toBe("rgb(224, 213, 192)"));
  expect(edgeColor()).toBe("rgb(224, 213, 192)");
});

it("returns to the frame when the community breakpoint removes the active mobile marker", async () => {
  history.replaceState(null, "", "/c/me/qa");
  document.body.style.backgroundColor = "rgb(5, 5, 5)";
  const { getByTestId } = surfaces();
  await waitFor(() => expect(color()).toBe("rgb(250, 246, 238)"));
  getByTestId("list").removeAttribute("data-community-mobile-surface");
  await waitFor(() => expect(color()).toBe("rgb(5, 5, 5)"));
  expect(edgeColor()).toBe("rgb(5, 5, 5)");
});

it("publishes edge and native colors before notifying and avoids unchanged writes", () => {
  document.body.style.backgroundColor = "rgb(17, 34, 51)";
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = "previous";
  document.head.appendChild(meta);
  const publications: string[][] = [];
  const listener = () => { publications.push([meta.content, edgeColor()]); };
  publicationListeners.push(listener);
  window.addEventListener("alook:theme-color-change", listener);
  const writeStyle = vi.spyOn(document.body.style, "setProperty");
  const writeMeta = vi.spyOn(meta, "content", "set");

  syncThemeColorToVisibleBackground();
  syncThemeColorToVisibleBackground();
  expect(publications).toEqual([["rgb(17, 34, 51)", "rgb(17, 34, 51)"]]);
  expect(writeStyle).toHaveBeenCalledOnce();
  expect(writeMeta).toHaveBeenCalledOnce();

  document.body.style.backgroundColor = "rgb(64, 32, 16)";
  syncThemeColorToVisibleBackground();
  expect(publications.at(-1)).toEqual(["rgb(64, 32, 16)", "rgb(64, 32, 16)"]);
  expect(publications).toHaveLength(2);
});

it("notifies missing edge publication without rewriting current native metadata", () => {
  document.body.style.backgroundColor = "rgb(17, 34, 51)";
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = "rgb(17, 34, 51)";
  document.head.appendChild(meta);
  const notified = vi.fn();
  publicationListeners.push(notified);
  window.addEventListener("alook:theme-color-change", notified);
  const writeMeta = vi.spyOn(meta, "content", "set");
  syncThemeColorToVisibleBackground();
  syncThemeColorToVisibleBackground();
  expect(edgeColor()).toBe("rgb(17, 34, 51)");
  expect(notified).toHaveBeenCalledOnce();
  expect(writeMeta).not.toHaveBeenCalled();
});

it("preserves both prior publications for a transparent document", () => {
  document.body.style.backgroundColor = "transparent";
  document.body.style.setProperty("--app-edge-fade-color", "prior-edge");
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = "prior-native";
  document.head.appendChild(meta);
  syncThemeColorToVisibleBackground();
  expect(color()).toBe("prior-native");
  expect(edgeColor()).toBe("prior-edge");
});

it("collapses duplicate media-scoped theme-color metas and syncs documentElement background for iOS Safari", () => {
  document.body.style.backgroundColor = "rgb(0, 0, 0)";
  const lightMeta = document.createElement("meta");
  lightMeta.name = "theme-color";
  lightMeta.media = "(prefers-color-scheme: light)";
  lightMeta.content = "#faf6ee";
  const darkMeta = document.createElement("meta");
  darkMeta.name = "theme-color";
  darkMeta.media = "(prefers-color-scheme: dark)";
  darkMeta.content = "#000000";
  document.head.appendChild(lightMeta);
  document.head.appendChild(darkMeta);

  syncThemeColorToVisibleBackground();

  const metas = Array.from(document.head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  expect(metas).toHaveLength(1);
  expect(metas[0]!.content).toBe("rgb(0, 0, 0)");
  expect(metas[0]!.hasAttribute("media")).toBe(false);
  expect(document.documentElement.style.backgroundColor).toBe("rgb(0, 0, 0)");
});

it("skips synchronous theme-color re-sync on in-community pathname transitions while syncing across the /c boundary", async () => {
  history.replaceState(null, "", "/c/channels/s1/c1");
  document.body.style.backgroundColor = "rgb(224, 213, 192)";
  const computedSpy = vi.spyOn(window, "getComputedStyle");
  const view = surfaces();
  await waitFor(() => expect(color()).toBe("rgb(250, 246, 238)"));
  computedSpy.mockClear();

  history.replaceState(null, "", "/c/channels/s1/c1/t/m1");
  view.rerender(<div data-slot="community-shell-root">
    <div style={{ backgroundColor: "rgb(250, 246, 238)" }}>
      <div data-testid="list" data-community-mobile-surface="list" />
    </div>
    <div style={{ backgroundColor: "rgb(255, 253, 248)" }}>
      <div data-testid="detail" hidden />
    </div>
    <ThemeColorSync />
  </div>);
  expect(computedSpy).not.toHaveBeenCalled();

  history.replaceState(null, "", "/");
  view.rerender(<div data-slot="community-shell-root">
    <div style={{ backgroundColor: "rgb(250, 246, 238)" }}>
      <div data-testid="list" data-community-mobile-surface="list" />
    </div>
    <div style={{ backgroundColor: "rgb(255, 253, 248)" }}>
      <div data-testid="detail" hidden />
    </div>
    <ThemeColorSync />
  </div>);
  await waitFor(() => expect(color()).toBe("rgb(224, 213, 192)"));
});

it("ignores non-theme script/preload head injections and body attribute mutations on public routes", async () => {
  history.replaceState(null, "", "/");
  document.body.style.backgroundColor = "rgb(244, 249, 233)";
  const computedSpy = vi.spyOn(window, "getComputedStyle");
  const view = render(<div><div data-testid="pub-node" /><ThemeColorSync /></div>);
  await waitFor(() => expect(color()).toBe("rgb(244, 249, 233)"));
  computedSpy.mockClear();

  const script = document.createElement("script");
  document.head.appendChild(script);
  const preload = document.createElement("link");
  preload.rel = "preload";
  preload.as = "script";
  document.head.appendChild(preload);
  view.getByTestId("pub-node").setAttribute("data-community-mobile-surface", "list");

  await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
  expect(computedSpy).not.toHaveBeenCalled();

  const styleEl = document.createElement("style");
  document.head.appendChild(styleEl);
  await waitFor(() => expect(computedSpy).toHaveBeenCalled());

  styleEl.remove();
  script.remove();
  preload.remove();
});

it("breaks the self-referential body edge-var loop on community shell fallback and preserves transparent fallback", () => {
  document.documentElement.setAttribute("data-community-shell-active", "true");
  document.body.style.setProperty("--app-edge-fade-color", "rgb(250, 246, 238)");
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = "rgb(250, 246, 238)";
  document.head.appendChild(meta);

  const readStyle = ((el: Element) => {
    if (el === document.body) {
      const edge = document.body.style.getPropertyValue("--app-edge-fade-color");
      return { backgroundColor: edge || "rgb(13, 13, 13)" } as CSSStyleDeclaration;
    }
    return getComputedStyle(el);
  }) as typeof getComputedStyle;

  try {
    syncThemeColorToVisibleBackground(document, readStyle);
    expect(edgeColor()).toBe("rgb(13, 13, 13)");
    expect(color()).toBe("rgb(13, 13, 13)");

    // Second call with unchanged computed body color re-restores inline var without re-dispatching.
    const notified = vi.fn();
    publicationListeners.push(notified);
    window.addEventListener("alook:theme-color-change", notified);
    syncThemeColorToVisibleBackground(document, readStyle);
    expect(edgeColor()).toBe("rgb(13, 13, 13)");
    expect(notified).not.toHaveBeenCalled();

    // Transparent body restores previous edge-fade color cleanly.
    const transparentRead = (
      () => ({ backgroundColor: "transparent" } as CSSStyleDeclaration)
    ) as typeof getComputedStyle;
    syncThemeColorToVisibleBackground(document, transparentRead);
    expect(edgeColor()).toBe("rgb(13, 13, 13)");
  } finally {
    document.documentElement.removeAttribute("data-community-shell-active");
  }
});

it("caches community frame paint during active ViewTransition and invalidates on head stylesheet changes", async () => {
  history.replaceState(null, "", "/c/channels/s1/c1");
  document.documentElement.classList.add("light");
  document.documentElement.setAttribute(THEME_PACK_ATTR, "technostalgia");
  document.documentElement.setAttribute(THEME_MODE_ATTR, "light");

  const view = render(
    <div data-slot="community-shell-root">
      <div data-slot="community-frame-paint" />
      <ThemeColorSync />
    </div>,
  );
  const framePaint = view.container.querySelector<HTMLElement>('[data-slot="community-frame-paint"]')!;
  const origGetComputedStyle = window.getComputedStyle;
  let computedBg = "rgb(224, 213, 192)";
  const spy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
    if (el === framePaint) return { backgroundColor: computedBg } as CSSStyleDeclaration;
    return origGetComputedStyle(el);
  });

  try {
    // Warm light mode cache via normal sync
    syncThemeColorToVisibleBackground();
    expect(color()).toBe("rgb(224, 213, 192)");
    expect(edgeColor()).toBe("rgb(224, 213, 192)");

    // Warm dark mode cache too
    document.documentElement.classList.remove("light");
    document.documentElement.classList.add("dark");
    document.documentElement.setAttribute(THEME_MODE_ATTR, "dark");
    computedBg = "rgb(5, 5, 5)";
    syncThemeColorToVisibleBackground();
    expect(color()).toBe("rgb(5, 5, 5)");

    // Now simulate an active ViewTransition switching back to cached light mode:
    // syncThemeColorToVisibleBackground must resolve from cache with 0 getComputedStyle calls,
    // and ThemeColorSync must defer its MutationObserver/event sync until transition settles.
    spy.mockClear();
    holdThemeSwitchGuardForTransition(1);
    document.documentElement.classList.remove("dark");
    document.documentElement.classList.add("light");
    document.documentElement.setAttribute(THEME_MODE_ATTR, "light");
    computedBg = "rgb(224, 213, 192)";
    syncThemeColorToVisibleBackground();
    expect(color()).toBe("rgb(224, 213, 192)");
    expect(edgeColor()).toBe("rgb(224, 213, 192)");
    expect(spy).not.toHaveBeenCalled();

    window.dispatchEvent(new Event(THEME_PACK_CHANGE_EVENT));
    // Stylesheet mutations arriving during an active ViewTransition also defer cleanly until settle.
    const duringTransitionStyle = document.createElement("style");
    document.head.appendChild(duringTransitionStyle);
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    expect(spy).not.toHaveBeenCalled();

    // Settling the ViewTransition flushes the deferred ThemeColorSync verification pass.
    releaseThemeSwitchGuardForTransition(1);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    duringTransitionStyle.remove();

    // Injecting back-to-back lazy stylesheets into <head> coalesces into a single deferred read
    // so cold overlay opens do not fire synchronous mid-open getComputedStyle reflows.
    spy.mockClear();
    computedBg = "rgb(240, 236, 228)";
    const styleEl = document.createElement("style");
    const linkEl = document.createElement("link");
    linkEl.rel = "stylesheet";
    document.head.appendChild(styleEl);
    document.head.appendChild(linkEl);
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    expect(spy).not.toHaveBeenCalled();
    await waitFor(() => expect(color()).toBe("rgb(240, 236, 228)"));
    expect(spy).toHaveBeenCalledTimes(1);
    styleEl.remove();
    linkEl.remove();
  } finally {
    resetThemeSwitchGuardForTest();
    invalidateThemeColorCache();
    document.documentElement.classList.remove("light", "dark");
    document.documentElement.removeAttribute(THEME_PACK_ATTR);
    document.documentElement.removeAttribute(THEME_MODE_ATTR);
    view.unmount();
  }
});

it("loads the self-hosted CJK brand font stylesheet asynchronously when document lang is zh-CN or zh-Hans", async () => {
  document.documentElement.lang = "en";
  const enView = render(<ThemeColorSync />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document.getElementById("alook-brand-cjk-font")).toBeNull();
  enView.unmount();

  for (const lang of ["zh-CN", "zh-Hans"] as const) {
    document.getElementById("alook-brand-cjk-font")?.remove();
    document.documentElement.lang = lang;
    const zhView = render(<ThemeColorSync />);
    await waitFor(() => {
      const link = document.getElementById("alook-brand-cjk-font") as HTMLLinkElement | null;
      expect(link).not.toBeNull();
      expect(link?.getAttribute("href")).toBe("/fonts/zhi-mang-xing/6.0.1/400.css");
      expect(link?.media).toBe("print");
    });
    zhView.unmount();
  }
});
