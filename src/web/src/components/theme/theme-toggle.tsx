"use client";

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, type MouseEvent } from "react";
import { useTheme } from "next-themes";
import { Sun, Moon } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { loadThemeRipple, toggleThemeRipple } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";

/** The one light/dark switch: an icon key (public pages, landing hero and nav). */
export function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useAtom(useCreateAtom(false));

  useEffect(() => { setMounted(true); }, [setMounted]);

  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    toggleThemeRipple(resolvedTheme, setTheme, event);
  };

  if (!mounted) {
    return (
      <IconButton variant="ghost" size="icon" className={cn("transition-opacity", className)} disabled tooltip="Toggle theme">
        <Sun className="size-4" />
      </IconButton>
    );
  }

  const Icon = resolvedTheme === "dark" ? Moon : Sun;

  return (
    <IconButton
      variant="ghost"
      size="icon"
      className={cn("transition-opacity", className)}
      onPointerEnter={() => { void loadThemeRipple(); }}
      onFocus={() => { void loadThemeRipple(); }}
      onClick={toggle}
      aria-label={resolvedTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
      tooltip={resolvedTheme === "dark" ? "Light theme" : "Dark theme"}
    >
      <Icon className="size-4" />
    </IconButton>
  );
}
