"use client";

import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ComponentProps } from "react";
import { SystemThemeRippleBridge } from "@/hooks/use-reduced-motion";

export function ThemeProvider({
  children,
  ...props
}: ComponentProps<typeof NextThemesProvider>) {
  return (
    <NextThemesProvider {...props}>
      <SystemThemeRippleBridge />
      {children}
    </NextThemesProvider>
  );
}
