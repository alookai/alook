"use client"

import { useEffect } from "react"
import { ensureBrandCjkFontLoaded } from "@/lib/brand-cjk-font"

export function useBrandCjkFont(text: string): void {
  useEffect(() => {
    if (text) ensureBrandCjkFontLoaded(text)
  }, [text])
}
