"use client";

import { useEffect } from "react";
import { useTheme } from "next-themes";
import { isTauri, isDesktop, tauriInvoke } from "@alook/shared/mode";
import { THEME_PACK_CHANGE_EVENT } from "@/lib/theme/registry-core";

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

    const sync = () => {
      const dark = document.documentElement.classList.contains("dark") || resolvedTheme === "dark";
      void syncTauriWindowTheme(dark, readTauriWindowBackground()).catch(() => {});
    };
    window.addEventListener("alook:theme-color-change", sync);
    window.addEventListener(THEME_PACK_CHANGE_EVENT, sync);
    sync();
    return () => {
      window.removeEventListener("alook:theme-color-change", sync);
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, sync);
    };
  }, [resolvedTheme]);

  return null;
}
