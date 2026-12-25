"use client";

import { useEffect } from "react";
import { useTheme } from "next-themes";
import { usePathname } from "next/navigation";
import { THEME_PACK_CHANGE_EVENT } from "@/lib/theme/registry-core";

const TRANSPARENT_COLORS = new Set(["transparent", "rgba(0, 0, 0, 0)"]);
let edgeFadePropertyRegistered = false;

function registerNonInheritedEdgeFadeProperty() {
  if (edgeFadePropertyRegistered) return;
  edgeFadePropertyRegistered = true;
  if (typeof CSS === "undefined" || typeof CSS.registerProperty !== "function") return;
  try {
    CSS.registerProperty({
      name: "--app-edge-fade-color",
      syntax: "*",
      inherits: false,
    });
  } catch {
    // Already registered in this document.
  }
}

export function syncThemeColorToVisibleBackground(
  doc: Document = document,
  readStyle: typeof getComputedStyle = getComputedStyle,
) {
  const pathname = doc.location?.pathname;
  let surface = pathname === "/c" || pathname?.startsWith("/c/")
    ? doc.querySelector<HTMLElement>('[data-community-startup-frame] [data-slot="community-frame-paint"]')
      ?? doc.querySelector<HTMLElement>('[data-slot="community-shell-root"] [data-community-mobile-surface]')
      ?? doc.querySelector<HTMLElement>('[data-slot="community-shell-root"] [data-slot="community-frame-paint"]')
    : null;
  let backgroundColor = "";
  while (surface) {
    backgroundColor = readStyle(surface).backgroundColor.trim();
    if (backgroundColor && !TRANSPARENT_COLORS.has(backgroundColor)) break;
    surface = surface.parentElement;
  }
  if (!surface) backgroundColor = readStyle(doc.body).backgroundColor.trim();
  if (!backgroundColor || TRANSPARENT_COLORS.has(backgroundColor)) return;
  registerNonInheritedEdgeFadeProperty();

  let changed = false;
  if (doc.documentElement?.style && doc.documentElement.style.backgroundColor !== backgroundColor) {
    doc.documentElement.style.backgroundColor = backgroundColor;
  }
  if (doc.body.style.getPropertyValue("--app-edge-fade-color") !== backgroundColor) {
    doc.body.style.setProperty("--app-edge-fade-color", backgroundColor);
    changed = true;
  }

  let themeColorMetas = Array.from(
    doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
  );

  if (themeColorMetas.length === 0) {
    const themeColorMeta = doc.createElement("meta");
    themeColorMeta.name = "theme-color";
    doc.head.appendChild(themeColorMeta);
    themeColorMetas = [themeColorMeta];
  } else if (themeColorMetas.length > 1 && doc.head && typeof themeColorMetas[1]?.remove === "function") {
    // Collapse duplicate media-scoped theme-color tags so iOS Safari evaluates one authoritative color.
    for (const extra of themeColorMetas.slice(1)) {
      extra.remove();
    }
    themeColorMetas = [themeColorMetas[0]!];
    changed = true;
  }

  for (const themeColorMeta of themeColorMetas) {
    let metaUpdated = false;
    if (typeof themeColorMeta.hasAttribute === "function" && themeColorMeta.hasAttribute("media")) {
      themeColorMeta.removeAttribute("media");
      metaUpdated = true;
    }
    if (themeColorMeta.content !== backgroundColor) {
      themeColorMeta.content = backgroundColor;
      metaUpdated = true;
    }
    if (metaUpdated) {
      changed = true;
      if (doc.head && themeColorMeta.parentNode === doc.head && typeof doc.head.appendChild === "function") {
        // Re-inserting into <head> forces WebKit/iOS Safari to re-evaluate theme-color
        // while preserving element identity for observers and tests.
        doc.head.appendChild(themeColorMeta);
      }
    }
  }
  if (changed) doc.defaultView?.dispatchEvent(new Event("alook:theme-color-change"));
}

function isThemeRelevantHeadNode(node: Node): boolean {
  if (!(node instanceof Element)) return false
  const tag = node.tagName
  if (tag === "META") return node.getAttribute("name")?.toLowerCase() === "theme-color"
  if (tag === "STYLE") return true
  if (tag === "LINK") return node.getAttribute("rel")?.toLowerCase() === "stylesheet"
  return false
}

function shouldSyncForMutation(record: MutationRecord): boolean {
  if (record.target === document.head) {
    for (const node of record.addedNodes) if (isThemeRelevantHeadNode(node)) return true
    for (const node of record.removedNodes) if (isThemeRelevantHeadNode(node)) return true
    return false
  }
  if (record.type === "attributes" && record.target instanceof Element && record.target.parentNode === document.head) {
    return isThemeRelevantHeadNode(record.target)
  }
  return true
}

export function ThemeColorSync() {
  const { resolvedTheme } = useTheme();
  const pathname = usePathname();
  const isCommunityRoute = pathname === "/c" || Boolean(pathname?.startsWith("/c/"));

  useEffect(() => {
    if (!resolvedTheme) return;

    let frame: number | null = null;
    let observer: MutationObserver | null = null;
    const scheduleSync = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        syncThemeColorToVisibleBackground();
        observer?.takeRecords();
      });
    };

    scheduleSync();
    window.addEventListener(THEME_PACK_CHANGE_EVENT, scheduleSync);
    window.addEventListener("alook:theme-surface-change", scheduleSync);

    observer = new MutationObserver((records) => {
      if (records.some(shouldSyncForMutation)) {
        scheduleSync();
      }
    });
    observer.observe(document.head, {
      attributes: true,
      attributeFilter: ["content", "media"],
      childList: true,
      subtree: true,
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "class",
        "data-alook-theme",
        "data-alook-style",
        "data-alook-preset",
        "data-color-mode",
        "data-tn-mode",
        "data-community-startup-active",
      ],
    });
    if (isCommunityRoute) {
      observer.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ["data-community-mobile-surface", "data-community-startup-frame"],
      });
    }

    return () => {
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, scheduleSync);
      window.removeEventListener("alook:theme-surface-change", scheduleSync);
      observer.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [isCommunityRoute, resolvedTheme]);

  return null;
}
