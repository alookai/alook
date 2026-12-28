"use client";

const TRANSPARENT_COLORS = new Set(["transparent", "rgba(0, 0, 0, 0)"]);
let edgeFadePropertyRegistered = false;

function registerNonInheritedEdgeFadeProperty(): void {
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
): void {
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

  const previousEdgeColor = doc.body.style.getPropertyValue("--app-edge-fade-color");
  let clearedEdgeForBodyRead = false;
  if (!surface) {
    const root = doc.documentElement;
    const bodyReadsEdgeVar = Boolean(
      previousEdgeColor
      && typeof doc.body.style.removeProperty === "function"
      && (root?.hasAttribute?.("data-community-shell-active")
        || root?.hasAttribute?.("data-community-startup-active")),
    );
    if (bodyReadsEdgeVar) {
      doc.body.style.removeProperty("--app-edge-fade-color");
      clearedEdgeForBodyRead = true;
    }
    backgroundColor = readStyle(doc.body).backgroundColor.trim();
  }
  if (!backgroundColor || TRANSPARENT_COLORS.has(backgroundColor)) {
    if (clearedEdgeForBodyRead && previousEdgeColor) {
      doc.body.style.setProperty("--app-edge-fade-color", previousEdgeColor);
    }
    return;
  }
  registerNonInheritedEdgeFadeProperty();

  let changed = false;
  if (doc.documentElement?.style && doc.documentElement.style.backgroundColor !== backgroundColor) {
    doc.documentElement.style.backgroundColor = backgroundColor;
  }
  if (previousEdgeColor !== backgroundColor) {
    doc.body.style.setProperty("--app-edge-fade-color", backgroundColor);
    changed = true;
  } else if (clearedEdgeForBodyRead) {
    doc.body.style.setProperty("--app-edge-fade-color", backgroundColor);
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
