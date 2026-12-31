"use client";

import { common_theme_dark } from "#paraglide/messages/common_theme_dark";
import { common_theme_light } from "#paraglide/messages/common_theme_light";
import { common_theme_switch_dark } from "#paraglide/messages/common_theme_switch_dark";
import { common_theme_switch_light } from "#paraglide/messages/common_theme_switch_light";
import { common_theme_toggle } from "#paraglide/messages/common_theme_toggle";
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
      <IconButton
        variant="ghost"
        size="icon"
        className={cn("transition-opacity", className)}
        disabled
        tooltip={common_theme_toggle()}
      >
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
      aria-label={isDark ? common_theme_switch_light() : common_theme_switch_dark()}
      tooltip={isDark ? common_theme_light() : common_theme_dark()}
    >
      <Icon className="size-4" />
    </IconButton>
  );
}
