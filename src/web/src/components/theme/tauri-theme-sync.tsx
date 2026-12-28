"use client";

import { useEffect } from "react";
import { useTheme } from "next-themes";
import { isTauri, isDesktop, tauriInvoke } from "@alook/shared/mode";
import { THEME_PACK_CHANGE_EVENT } from "@/lib/theme/registry-core";
import {
  isThemeViewTransitionActive,
  onThemeViewTransitionSettled,
} from "@/lib/theme/theme-switch-guard";

export function readTauriWindowBackground(
  doc: Document = document,
): [number, number, number] | null {
  const published = doc.body?.style.getPropertyValue("--app-edge-fade-color").trim();
  if (!published) return null;
  try {
    const canvas = doc.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "transparent";
    context.fillStyle = published;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    return alpha === 255 ? [red, green, blue] : null;
  } catch {
    return null;
  }
}

let splashscreenClosed = false;

export function resetTauriSplashscreenSyncForTest() {
  splashscreenClosed = false;
}

export async function syncTauriWindowTheme(dark: boolean, background: [number, number, number] | null = null) {
  const shouldCloseSplashscreen = !splashscreenClosed;
  splashscreenClosed = true;
  try {
    await tauriInvoke("set_window_theme", { dark, ...(background ? { background } : {}) });
  } finally {
    if (shouldCloseSplashscreen) {
      await tauriInvoke("close_splashscreen").catch(() => {});
    }
  }
}

export function TauriThemeSync() {
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    if (!isTauri() || !isDesktop()) return;
    if (!resolvedTheme) return;

    let deferred = false;
    let lastDeferredKey: string | null = null;
    const syncNow = (dedupe: boolean) => {
      const root = document.documentElement;
      const dark = root.classList.contains("dark")
        ? true
        : root.classList.contains("light")
          ? false
          : resolvedTheme === "dark";
      const background = readTauriWindowBackground();
      const key = `${dark ? 1 : 0}:${background ? background.join(",") : ""}`;
      if (dedupe && key === lastDeferredKey) return;
      lastDeferredKey = key;
      void syncTauriWindowTheme(dark, background).catch(() => {});
    };
    const sync = () => {
      if (isThemeViewTransitionActive()) {
        deferred = true;
        return;
      }
      deferred = false;
      syncNow(false);
    };
    const unsubscribeSettled = onThemeViewTransitionSettled(() => {
      if (!deferred) return;
      deferred = false;
      syncNow(true);
    });
    window.addEventListener("alook:theme-color-change", sync);
    window.addEventListener(THEME_PACK_CHANGE_EVENT, sync);
    sync();
    return () => {
      unsubscribeSettled();
      window.removeEventListener("alook:theme-color-change", sync);
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, sync);
    };
  }, [resolvedTheme]);

  return null;
}
