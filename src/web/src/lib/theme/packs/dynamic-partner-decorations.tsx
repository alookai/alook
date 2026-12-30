"use client"

import { memo, type CSSProperties } from "react"
import type {
  PartnerThemeCatalogEntry,
  PartnerThemeDecoration,
  PartnerThemeDecorationAnchor,
} from "@alook/shared/partner-theme-pack"
import type { ThemeMode } from "../registry-core"
import type { ThemePackDecorations } from "../pack-registry-runtime"
import safeZone from "./theme-safe-zone.module.css"

const R2_RASTER_ASSET_KEY_RE =
  /^[a-z0-9][a-z0-9_-]{0,63}\/[a-f0-9]{16}\.(?:webp|png|avif)$/

type DecorationSlot = "sidebar" | "conversation" | "invite"

function getAnchorClass(anchor: PartnerThemeDecorationAnchor | undefined): string {
  if (anchor === "top-right") return safeZone.anchorTopRight
  if (anchor === "bottom-left") return safeZone.anchorBottomLeft
  return safeZone.anchorBottomRight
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

  return (
    <div
      data-theme-template="r2-image"
      data-theme-slot={slot}
      className={anchorClass}
    >
      <img
        src={`/api/public/theme-packs/assets/${assetKey}`}
        alt=""
        aria-hidden="true"
        loading="lazy"
        decoding="async"
        draggable={false}
        className={safeZone.r2RasterImage}
        style={{
          maxWidth: `${decoration.maxWidthPx}px`,
          opacity,
        }}
      />
    </div>
  )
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
        <div className={safeBoxClass}>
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

  if (!sidebar && !conversation && !invite) return null

  const decorations: ThemePackDecorations = {
    ...(sidebar ? { sidebarBackdrop: sidebar } : {}),
    ...(conversation ? { conversationBackdrop: conversation } : {}),
    ...(invite ? { inviteBackdrop: invite } : {}),
  }
  cachedDecorations.set(cacheKey, decorations)
  return decorations
}
