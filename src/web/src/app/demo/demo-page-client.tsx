"use client"

import "@/app/community-utilities.css"
import { useSearchParams } from "next/navigation"
import styles from "@/components/home/landing-interactive-demo-frame.module.css"
import tn from "@/components/brand/technostalgia-community"
import LandingInteractiveShell from "@/components/home/landing-interactive-shell"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  getThemePack,
  resolveThemePackId,
} from "@/lib/theme/registry"
import { DEFAULT_THEME_PACK_BODY_CLASS } from "@/lib/theme/pack-registry-runtime"
import { createThemeScope } from "@/lib/theme/pack-contract"

function normalizeServerThemeQuery(raw: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("{")) return trimmed
  const [packPart, modePart] = trimmed.split(":")
  if (!packPart) return null
  if (modePart === "light" || modePart === "dark") {
    return JSON.stringify({ v: 1, pack: packPart, mode: modePart })
  }
  return packPart
}

export function DemoPageClient() {
  const searchParams = useSearchParams()
  const rawMode = searchParams.get("tn")
  const rawTheme = searchParams.get("theme")
  const rawServerTheme = searchParams.get("serverTheme")
  const packId = resolveThemePackId(rawTheme ?? undefined)
  const pack = getThemePack(packId)
  const requestedMode = rawMode === "light" || rawMode === "dark" ? rawMode : undefined
  const mode = pack.supportedModes.length === 1 ? pack.supportedModes[0] : requestedMode
  const serverTheme = normalizeServerThemeQuery(rawServerTheme)
  const scopedDemo = Boolean(serverTheme) || packId !== DEFAULT_THEME_PACK_ID || Boolean(mode)
  const shellThemeScope = scopedDemo
    ? createThemeScope({
      scopeId: "shell",
      packId,
      mode: mode ?? pack.defaultMode,
    })
    : undefined
  const themed = mode === "light" || mode === "dark"
  const packClass = packId === DEFAULT_THEME_PACK_ID ? DEFAULT_THEME_PACK_BODY_CLASS : ""
  const pageExtra = packId === DEFAULT_THEME_PACK_ID ? tn.page : ""
  const rootClassName = [
    styles.previewRoot,
    !scopedDemo && (themed || packId !== DEFAULT_THEME_PACK_ID) ? packClass : "",
    !scopedDemo && themed ? pageExtra : "",
    mode === "dark" ? "dark" : "",
  ]
    .filter(Boolean)
    .join(" ")

  return (
    <div
      className={rootClassName}
      {...{
        ...(!scopedDemo ? { [THEME_PACK_ATTR]: packId } : {}),
        ...(mode ? { [THEME_MODE_ATTR]: mode, "data-tn-mode": mode } : {}),
      }}
    >
      <LandingInteractiveShell
        shellThemeScope={shellThemeScope}
        serverThemeMap={serverTheme ? { "demo-studio": serverTheme } : undefined}
      />
    </div>
  )
}
