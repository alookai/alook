import type { Metadata } from "next"
import styles from "@/components/home/landing-interactive-shell.module.css"
import tn from "@/components/brand/technostalgia.module.css"
import LandingInteractiveShell from "@/components/home/landing-interactive-shell"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  getThemePack,
  resolveThemePackId,
} from "@/lib/theme/registry"
import { THEME_PACK_BODY_CLASSES } from "@/lib/theme/theme-styles"

export const metadata: Metadata = { title: "Alook", robots: { index: false, follow: false } }

export default async function DemoPage({
  searchParams,
}: {
  searchParams: Promise<{ tn?: string; theme?: string }>
}) {
  const { tn: rawMode, theme: rawTheme } = await searchParams
  const packId = resolveThemePackId(rawTheme)
  const pack = getThemePack(packId)
  const requestedMode = rawMode === "light" || rawMode === "dark" ? rawMode : undefined
  const mode = pack.supportedModes.length === 1 ? pack.supportedModes[0] : requestedMode
  const themed = mode === "light" || mode === "dark"
  const packClass = THEME_PACK_BODY_CLASSES[packId]
  const pageExtra = packId === DEFAULT_THEME_PACK_ID ? tn.page : ""
  const rootClassName = [
    styles.previewRoot,
    themed || packId !== DEFAULT_THEME_PACK_ID ? packClass : "",
    themed ? pageExtra : "",
    mode === "dark" ? "dark" : "",
  ]
    .filter(Boolean)
    .join(" ")

  return (
    <div
      className={rootClassName}
      {...{
        [THEME_PACK_ATTR]: packId,
        ...(mode ? { [THEME_MODE_ATTR]: mode, "data-tn-mode": mode } : {}),
      }}
    >
      <LandingInteractiveShell />
    </div>
  )
}
