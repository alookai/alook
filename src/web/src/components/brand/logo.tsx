"use client";

import { useTheme } from "next-themes";
import Image from "next/image";
import { toggleThemeRipple } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";

const sizes = {
  sm: { icon: 28, text: "text-2xl" },
  lg: { icon: 36, text: "text-4xl" },
} as const;

export function Logo({
  size = "sm",
  className,
  iconOnly = false,
}: {
  size?: "sm" | "lg";
  className?: string;
  iconOnly?: boolean;
}) {
  const { icon, text } = sizes[size];
  const { resolvedTheme, setTheme } = useTheme();

  return (
    <button
      type="button"
      data-slot="brand-logo"
      onClick={(event) => toggleThemeRipple(resolvedTheme, setTheme, event)}
      aria-label={iconOnly ? "Toggle theme" : "Alook — Toggle theme"}
      className={cn(
        "alook-control-touch relative flex items-center gap-2 rounded-md cursor-pointer select-none outline-none transition-opacity hover:opacity-70 focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      <Image
        src="/alook.svg"
        alt=""
        width={icon}
        height={icon}
      />
      {!iconOnly && (
        <span
          className={cn(text, "font-black tracking-tight")}
          style={{ fontFamily: "var(--font-brand)" }}
        >
          Alook
        </span>
      )}
    </button>
  );
}
