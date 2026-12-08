"use client";

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect } from "react";
import { useTheme } from "next-themes";
import { Sun, Moon } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";

/** The one light/dark switch: an icon key (public pages, landing hero and nav). */
export function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useAtom(useCreateAtom(false));

  useEffect(() => { setMounted(true); }, [setMounted]);

  const toggle = () => {
    setTheme(resolvedTheme === "dark" ? "light" : "dark");
  };

  if (!mounted) {
    return (
      <IconButton variant="ghost" size="icon" className={className} disabled tooltip="Toggle theme">
        <Sun className="size-4" />
      </IconButton>
    );
  }

  const Icon = resolvedTheme === "dark" ? Moon : Sun;

  return (
    <IconButton
      variant="ghost"
      size="icon"
      className={className}
      onClick={toggle}
      aria-label={resolvedTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
      tooltip={resolvedTheme === "dark" ? "Light theme" : "Dark theme"}
    >
      <Icon className="size-4" />
    </IconButton>
  );
}
