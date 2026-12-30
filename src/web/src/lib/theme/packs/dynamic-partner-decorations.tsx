"use client"

import { memo, type CSSProperties } from "react"
import {
  R2_RASTER_ASSET_KEY_RE,
  type PartnerThemeCatalogEntry,
  type PartnerThemeDecoration,
  type PartnerThemeDecorationAnchor,
  type PartnerThemeObjectPosition,
  type PartnerThemeTopStripDecoration,
} from "@alook/shared/partner-theme-pack"
import { useThemeAssetUrl } from "@/hooks/use-theme-asset-url"
import type { ThemeMode } from "../registry-core"
import type { ThemePackDecorations } from "../pack-registry-runtime"
import safeZone from "./theme-safe-zone.module.css"

function CachedThemeRasterImage({
  assetKey,
  className,
  style,
  ambientSlot,
}: {
  assetKey: string
  className: string
  style: CSSProperties
  ambientSlot?: DecorationSlot
}) {
  const resolvedSrc = useThemeAssetUrl(assetKey)
  if (!resolvedSrc) return null
  return (
    <img
      src={resolvedSrc}
      alt=""
      aria-hidden="true"
      data-theme-ambient-slot={ambientSlot}
      loading="lazy"
      decoding="async"
      draggable={false}
      className={className}
      style={style}
    />
  )
}

type DecorationSlot = "sidebar" | "conversation" | "invite"

const OBJECT_POSITION_CSS: Readonly<Record<PartnerThemeObjectPosition, string>> = {
  center: "center center",
  top: "center top",
  bottom: "center bottom",
  left: "left center",
  right: "right center",
  "top-left": "left top",
  "top-right": "right top",
  "bottom-left": "left bottom",
  "bottom-right": "right bottom",
}

function getAnchorClass(anchor: PartnerThemeDecorationAnchor | undefined): string {
  if (anchor === "top-right") return safeZone.anchorTopRight
  if (anchor === "bottom-left") return safeZone.anchorBottomLeft
  if (anchor === "bottom") return safeZone.anchorBottom
  if (anchor === "right") return safeZone.anchorRight
  if (anchor === "fill") return safeZone.anchorFill
  return safeZone.anchorBottomRight
}

function resolveMotifObjectPosition(
  anchor: PartnerThemeDecorationAnchor,
  position: PartnerThemeObjectPosition | undefined,
): string | undefined {
  if (position) return OBJECT_POSITION_CSS[position]
  if (anchor === "bottom") return OBJECT_POSITION_CSS.bottom
  if (anchor === "right") return OBJECT_POSITION_CSS.right
  return undefined
}

function buildDiagonalSpectrumStyle(
  decoration: Extract<PartnerThemeDecoration, { type: "diagonal-spectrum" }>,
  mode: ThemeMode,
): CSSProperties {
  const stops = mode === "dark" ? decoration.stopsDark : decoration.stopsLight
  const opacity = mode === "dark" ? decoration.opacityDark : decoration.opacityLight
  const bandPx = decoration.bandWidthPx ?? 72
  const anchor = decoration.anchor ?? "bottom-right"
  const halfPct = Math.round(Math.min(30, Math.max(8, (bandPx / 140) * 24)))
  const colorList = stops.join(", ")
  const stripeGradient = [
    `linear-gradient(${decoration.angleDeg}deg,`,
    `transparent ${50 - halfPct}%,`,
    `${colorList},`,
    `transparent ${50 + halfPct}%)`,
  ].join(" ")
  const maskOrigin =
    anchor === "top-right"
      ? "78% 24%"
      : anchor === "bottom-left"
        ? "28% 78%"
        : "78% 76%"
  const fadeMask = [
    `radial-gradient(ellipse 56% 52% at ${maskOrigin},`,
    "#000 0%, rgba(0, 0, 0, 0.78) 42%, transparent 86%)",
  ].join(" ")
  return {
    backgroundImage: stripeGradient,
    opacity,
    maskImage: fadeMask,
    WebkitMaskImage: fadeMask,
  }
}

function renderAmbientLayer(
  decoration: PartnerThemeDecoration,
  mode: ThemeMode,
  slot: DecorationSlot,
) {
  if (decoration.type !== "r2-image") return null
  const ambientKey =
    mode === "dark" ? decoration.ambientAssetKeyDark : decoration.ambientAssetKeyLight
  if (!ambientKey || !R2_RASTER_ASSET_KEY_RE.test(ambientKey)) return null
  const opacity =
    mode === "dark"
      ? (decoration.ambientOpacityDark ?? decoration.opacityDark)
      : (decoration.ambientOpacityLight ?? decoration.opacityLight)
  const objectPosition = decoration.ambientPosition
    ? OBJECT_POSITION_CSS[decoration.ambientPosition]
    : undefined
  return (
    <CachedThemeRasterImage
      assetKey={ambientKey}
      ambientSlot={slot}
      className={safeZone.ambientBackdropImage}
      style={{
        opacity,
        ...(objectPosition ? { objectPosition } : {}),
      }}
    />
  )
}

function renderDecorationContent(
  decoration: PartnerThemeDecoration,
  mode: ThemeMode,
  slot: DecorationSlot,
) {
  if (decoration.type === "none") return null

  if (decoration.type === "diagonal-spectrum") {
    return (
      <div
        data-theme-template="diagonal-spectrum"
        data-theme-slot={slot}
        className={safeZone.spectrumBand}
        style={buildDiagonalSpectrumStyle(decoration, mode)}
      />
    )
  }

  const assetKey = mode === "dark" ? decoration.assetKeyDark : decoration.assetKeyLight
  if (!R2_RASTER_ASSET_KEY_RE.test(assetKey)) return null
  const opacity = mode === "dark" ? decoration.opacityDark : decoration.opacityLight
  const anchorClass = getAnchorClass(decoration.anchor)
  const isBoundedBox =
    decoration.anchor === "fill"
    || decoration.anchor === "bottom"
    || decoration.anchor === "right"
  const imgClass =
    decoration.fit === "cover"
      ? safeZone.r2CoverImage
      : isBoundedBox
        ? safeZone.r2ContainFillImage
        : safeZone.r2RasterImage
  const objectPosition = resolveMotifObjectPosition(decoration.anchor, decoration.position)
  const wrapperMaxWidth =
    (decoration.anchor === "right" || decoration.anchor === "bottom")
    && decoration.maxWidthPx !== undefined
      ? `${decoration.maxWidthPx}px`
      : undefined
  const imgMaxWidth =
    !isBoundedBox && decoration.maxWidthPx !== undefined
      ? `${decoration.maxWidthPx}px`
      : undefined

  return (
    <div
      data-theme-template="r2-image"
      data-theme-slot={slot}
      className={anchorClass}
      style={wrapperMaxWidth ? { maxWidth: wrapperMaxWidth } : undefined}
    >
      <CachedThemeRasterImage
        assetKey={assetKey}
        className={imgClass}
        style={{
          ...(imgMaxWidth ? { maxWidth: imgMaxWidth } : {}),
          ...(objectPosition ? { objectPosition } : {}),
          opacity,
        }}
      />
    </div>
  )
}

function createTopStripBackdrop(
  packId: string,
  decoration: Extract<PartnerThemeTopStripDecoration, { type: "r2-image" }>,
) {
  const TopStripBackdrop = memo(function DynamicPartnerTopStripBackdrop({
    mode,
  }: {
    mode: ThemeMode
  }) {
    const assetKey = mode === "dark" ? decoration.assetKeyDark : decoration.assetKeyLight
    if (!R2_RASTER_ASSET_KEY_RE.test(assetKey)) return null
    const opacity = mode === "dark" ? decoration.opacityDark : decoration.opacityLight
    const heightPx = decoration.heightPx ?? 32

    return (
      <div
        aria-hidden="true"
        data-theme-decoration={`${packId}-top-strip`}
        className={safeZone.mainHost}
      >
        <div data-safe-zone-motif="" className={safeZone.mainMotif}>
          <div
            data-theme-template="r2-image"
            data-theme-slot="conversationTopStrip"
            className={safeZone.mainHeaderGarland}
            style={{ height: `${heightPx}px` }}
          >
            <CachedThemeRasterImage
              assetKey={assetKey}
              className={safeZone.topStripImage}
              style={{ opacity }}
            />
          </div>
        </div>
      </div>
    )
  })
  TopStripBackdrop.displayName = `DynamicPartnerBackdrop(${packId}:topStrip)`
  return TopStripBackdrop
}

function createSlotBackdrop(
  packId: string,
  slot: DecorationSlot,
  decoration: PartnerThemeDecoration,
) {
  const hostClass =
    slot === "sidebar"
      ? safeZone.sidebarHost
      : slot === "invite"
        ? safeZone.inviteHost
        : safeZone.conversationHost
  const safeBoxClass =
    slot === "sidebar"
      ? safeZone.sidebarSafeBox
      : slot === "invite"
        ? safeZone.inviteSafeBox
        : safeZone.convSafeBox
  const usesFullBleedBox =
    decoration.type === "r2-image"
    && (
      decoration.anchor === "fill"
      || decoration.anchor === "bottom"
      || decoration.anchor === "right"
    )
  const boxClass = usesFullBleedBox ? safeZone.fullBleedBox : safeBoxClass
  const motifClass =
    slot === "sidebar"
      ? safeZone.sidebarMotif
      : slot === "invite"
        ? safeZone.inviteMotif
        : safeZone.convMotif

  const SlotBackdrop = memo(function DynamicPartnerSlotBackdrop({
    mode,
  }: {
    mode: ThemeMode
  }) {
    return (
      <div
        aria-hidden="true"
        data-theme-decoration={`${packId}-${slot}`}
        className={hostClass}
      >
        {renderAmbientLayer(decoration, mode, slot)}
        <div
          data-theme-box={usesFullBleedBox ? "full" : "safe"}
          className={boxClass}
        >
          <div data-safe-zone-motif="" className={motifClass}>
            {renderDecorationContent(decoration, mode, slot)}
          </div>
        </div>
      </div>
    )
  })
  SlotBackdrop.displayName = `DynamicPartnerBackdrop(${packId}:${slot})`
  return SlotBackdrop
}

const cachedDecorations = new Map<string, ThemePackDecorations>()

export function createDynamicPartnerDecorations(
  entry: PartnerThemeCatalogEntry,
): ThemePackDecorations | null {
  const spec = entry.config.decoration
  if (!spec) return null

  const cacheKey = `${entry.id}:v${entry.version}`
  const existing = cachedDecorations.get(cacheKey)
  if (existing) return existing

  const topStrip =
    spec.conversationTopStrip && spec.conversationTopStrip.type !== "none"
      ? createTopStripBackdrop(entry.id, spec.conversationTopStrip)
      : undefined
  const sidebar =
    spec.sidebar && spec.sidebar.type !== "none"
      ? createSlotBackdrop(entry.id, "sidebar", spec.sidebar)
      : undefined
  const conversation =
    spec.conversation && spec.conversation.type !== "none"
      ? createSlotBackdrop(entry.id, "conversation", spec.conversation)
      : undefined
  const invite =
    spec.invite && spec.invite.type !== "none"
      ? createSlotBackdrop(entry.id, "invite", spec.invite)
      : undefined

  if (!topStrip && !sidebar && !conversation && !invite) return null

  const result: ThemePackDecorations = {
    ...(topStrip ? { mainBackdrop: topStrip } : {}),
    ...(sidebar ? { sidebarBackdrop: sidebar } : {}),
    ...(conversation ? { conversationBackdrop: conversation } : {}),
    ...(invite ? { inviteBackdrop: invite } : {}),
  }
  cachedDecorations.set(cacheKey, result)
  return result
}
