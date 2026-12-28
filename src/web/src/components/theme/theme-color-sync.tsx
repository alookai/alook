"use client";

import { useEffect } from "react";
import { useTheme } from "next-themes";
import { usePathname } from "next/navigation";
import {
  THEME_PACK_CHANGE_EVENT,
  invalidateThemeColorCache,
  isThemeViewTransitionActive,
  onThemeViewTransitionSettled,
  syncThemeColorToVisibleBackground,
} from "@/lib/theme/registry-core";

export { syncThemeColorToVisibleBackground };

function isThemeRelevantHeadNode(node: Node): boolean {
  if (!(node instanceof Element)) return false
  const tag = node.tagName
  if (tag === "META") return node.getAttribute("name")?.toLowerCase() === "theme-color"
  if (tag === "STYLE") return true
  if (tag === "LINK") return node.getAttribute("rel")?.toLowerCase() === "stylesheet"
  return false
}

function isStylesheetHeadNode(node: Node): boolean {
  if (!(node instanceof Element)) return false
  if (node.tagName === "STYLE") return true
  return node.tagName === "LINK" && node.getAttribute("rel")?.toLowerCase() === "stylesheet"
}

function shouldInvalidateCacheForMutation(record: MutationRecord): boolean {
  if (record.target === document.head) {
    for (const node of record.addedNodes) if (isStylesheetHeadNode(node)) return true
    for (const node of record.removedNodes) if (isStylesheetHeadNode(node)) return true
    return false
  }
  return record.target instanceof Element && record.target.parentNode === document.head
    && isStylesheetHeadNode(record.target)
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
    let deferredDuringTransition = false;
    let observer: MutationObserver | null = null;
    const scheduleSync = () => {
      if (isThemeViewTransitionActive()) {
        deferredDuringTransition = true;
        return;
      }
      deferredDuringTransition = false;
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (isThemeViewTransitionActive()) {
          deferredDuringTransition = true;
          return;
        }
        syncThemeColorToVisibleBackground();
        observer?.takeRecords();
      });
    };

    const unsubscribeSettled = onThemeViewTransitionSettled(() => {
      if (!deferredDuringTransition) return;
      deferredDuringTransition = false;
      scheduleSync();
    });

    scheduleSync();
    window.addEventListener(THEME_PACK_CHANGE_EVENT, scheduleSync);
    window.addEventListener("alook:theme-surface-change", scheduleSync);

    observer = new MutationObserver((records) => {
      if (records.some(shouldInvalidateCacheForMutation)) {
        invalidateThemeColorCache();
      }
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
      unsubscribeSettled();
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, scheduleSync);
      window.removeEventListener("alook:theme-surface-change", scheduleSync);
      observer.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [isCommunityRoute, resolvedTheme]);

  return null;
}
