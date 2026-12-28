"use client";

import { Toaster } from "sonner";
import { useTheme } from "next-themes";
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { useThemePack } from "@/lib/theme/theme-context";
import { useEnsureThemePack } from "@/hooks/use-theme-pack-assets";

export function ToasterProvider() {
  const { resolvedTheme } = useTheme();
  const { activePackId, effectiveMode } = useThemePack();
  const isMobile = useIsMobile();
  const packClass = useEnsureThemePack(activePackId)?.bodyClass ?? "";

  return (
    <div
      className={packClass}
      data-alook-theme={activePackId}
      data-theme-mode={effectiveMode}
      data-color-mode={effectiveMode}
      data-tn-mode={effectiveMode}
    >
      <Toaster
        theme={(resolvedTheme as "light" | "dark") ?? "system"}
        closeButton
        position={isMobile ? "bottom-center" : "bottom-right"}
        icons={{
          success: <CircleCheckIcon className="size-4" />,
          info: <InfoIcon className="size-4" />,
          warning: <TriangleAlertIcon className="size-4" />,
          error: <OctagonXIcon className="size-4" />,
          loading: <Loader2Icon className="size-4 animate-spin motion-reduce:animate-none" />,
          close: <XIcon className="size-3.5" />,
        }}
        offset={{
          top: "calc(var(--app-shell-top) + 32px)",
          right: "calc(var(--app-safe-area-right) + 32px)",
          bottom: "calc(var(--app-safe-area-bottom) + 32px)",
          left: "calc(var(--app-safe-area-left) + 32px)",
        }}
        mobileOffset={{
          top: "calc(var(--app-shell-top) + 16px)",
          right: "calc(var(--app-safe-area-right) + 16px)",
          bottom: "calc(var(--app-safe-area-bottom) + 72px)",
          left: "calc(var(--app-safe-area-left) + 16px)",
        }}
      />
    </div>
  );
}
