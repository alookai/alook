"use client"

import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import { MachineBotsTile } from "./machine-bots-tile"
import { MachineConnectTile } from "./machine-connect-tile"
import { MachineCrossControlTile } from "./machine-cross-control-tile"
import { MachinePrivacyTile } from "./machine-privacy-tile"

export const MACHINE_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "connect",
    title: "Connect to Alook",
    tile: MachineConnectTile,
    body: "Connect your computer once. Reach your local bots and tools from your phone or browser anywhere.",
  },
  {
    key: "privacy",
    title: "Private by default",
    tile: MachinePrivacyTile,
    body: "Your files and AI tools stay on your machine. Local filters block sensitive data before anything leaves.",
  },
  {
    key: "bots",
    title: "One machine, many bots",
    tile: MachineBotsTile,
    body: "Run multiple bots on one machine. Each bot stays online whenever its host computer is awake.",
  },
  {
    key: "cross-control",
    title: "Cross-machine control",
    tile: MachineCrossControlTile,
    body: "Let a bot act on your other online machines — running commands, files, or apps over an encrypted link.",
  },
] as const

export function MachineHelpGallery({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <HelpGalleryDialog
      open={open}
      onOpenChange={onOpenChange}
      title="How machines work"
      description="Four essentials for connecting your computers."
      slides={MACHINE_HELP_SLIDES}
      idPrefixBase="machine-help"
      testId="machine-help-gallery"
    />
  )
}
