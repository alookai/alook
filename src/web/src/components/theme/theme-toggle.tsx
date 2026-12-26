"use client";

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect } from "react";
import { Sun, Moon } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { useThemeRippleTrigger } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";

/** The one light/dark switch: an icon key (public pages, landing hero and nav). */
export function ThemeToggle({ className }: { className?: string }) {
  const [resolvedTheme, rippleTrigger] = useThemeRippleTrigger();
  const [mounted, setMounted] = useAtom(useCreateAtom(false));

  useEffect(() => { setMounted(true); }, [setMounted]);

  if (!mounted) {
    return (
      <IconButton variant="ghost" size="icon" className={cn("transition-opacity", className)} disabled tooltip="Toggle theme">
        <Sun className="size-4" />
      </IconButton>
    );
  }

  const isDark = resolvedTheme === "dark";
  const Icon = isDark ? Moon : Sun;

  return (
    <IconButton
      variant="ghost"
      size="icon"
      className={cn("transition-opacity", className)}
      {...rippleTrigger}
      aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
      tooltip={isDark ? "Light theme" : "Dark theme"}
    >
      <Icon className="size-4" />
    </IconButton>
  );
}
