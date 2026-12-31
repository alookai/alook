"use client";

import { brand_logo_toggle_theme } from "#paraglide/messages/brand_logo_toggle_theme";
import { common_theme_toggle } from "#paraglide/messages/common_theme_toggle";
import Image from "next/image";
import { useThemeRippleTrigger } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";

export function Logo({
  size = "sm",
  className,
  iconOnly = false,
}: {
  size?: "sm" | "lg";
  className?: string;
  iconOnly?: boolean;
}) {
  const isLarge = size === "lg";
  const icon = isLarge ? 36 : 28;
  const [, rippleTrigger] = useThemeRippleTrigger();

  return (
    <button
      type="button"
      data-slot="brand-logo"
      {...rippleTrigger}
      aria-label={iconOnly ? common_theme_toggle() : brand_logo_toggle_theme()}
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
          className={`${isLarge ? "text-4xl" : "text-2xl"} font-black tracking-tight`}
          style={{ fontFamily: "var(--font-brand)" }}
        >
          Alook
        </span>
      )}
    </button>
  );
}
