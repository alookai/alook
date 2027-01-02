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

function isStylesheetHeadNode(node: Node): boolean {
  if (!(node instanceof Element)) return false
  return node.tagName === "STYLE"
    || (node.tagName === "LINK" && node.getAttribute("rel")?.toLowerCase() === "stylesheet")
}

function isThemeRelevantHeadNode(node: Node): boolean {
  if (isStylesheetHeadNode(node)) return true
  return node instanceof Element
    && node.tagName === "META"
    && node.getAttribute("name")?.toLowerCase() === "theme-color"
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
    const docLang = document.documentElement.lang;
    if (docLang === "zh-CN" || docLang === "zh-Hans") {
      void import("@/lib/brand-cjk-font").then((m) => m.injectBrandCjkFontStylesheet()).catch(() => {});
    }
    if (!resolvedTheme) return;

    let frame: number | null = null;
    let stylesheetTimer: ReturnType<typeof setTimeout> | null = null;
    let deferredDuringTransition = false;
    let observer: MutationObserver | null = null;
    const clearScheduled = () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      if (stylesheetTimer !== null) {
        clearTimeout(stylesheetTimer);
        stylesheetTimer = null;
      }
    };
    const scheduleSync = () => {
      if (isThemeViewTransitionActive()) {
        deferredDuringTransition = true;
        return;
      }
      deferredDuringTransition = false;
      clearScheduled();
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
    const scheduleStylesheetSync = () => {
      if (isThemeViewTransitionActive()) {
        deferredDuringTransition = true;
        return;
      }
      if (frame !== null) return;
      if (stylesheetTimer !== null) clearTimeout(stylesheetTimer);
      stylesheetTimer = setTimeout(() => {
        stylesheetTimer = null;
        scheduleSync();
      }, 180);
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
      const hasStylesheetMutation = records.some(shouldInvalidateCacheForMutation);
      if (hasStylesheetMutation) {
        invalidateThemeColorCache();
      }
      if (records.some(shouldSyncForMutation)) {
        const onlyStylesheetMutations =
          hasStylesheetMutation
          && records.every((record) => !shouldSyncForMutation(record) || shouldInvalidateCacheForMutation(record));
        if (onlyStylesheetMutations) {
          scheduleStylesheetSync();
        } else {
          scheduleSync();
        }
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
      clearScheduled();
    };
  }, [isCommunityRoute, resolvedTheme]);

  return null;
}
