"use client"

import { useEffect } from "react"
import { containsCjkBrandChar, ensureBrandCjkFontLoaded, type BrandCjkTextInput } from "@/lib/brand-cjk-font"

export function useBrandCjkFont(text: BrandCjkTextInput): void {
  const needsCjk = containsCjkBrandChar(text)
  useEffect(() => {
    if (needsCjk) ensureBrandCjkFontLoaded()
  }, [needsCjk])
}
