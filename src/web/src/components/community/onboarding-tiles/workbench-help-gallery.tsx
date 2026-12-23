"use client"

import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import { WorkbenchAgentTile } from "./workbench-agent-tile"
import { WorkbenchMentionBotTile } from "./workbench-mention-bot-tile"
import { WorkbenchProjectTile } from "./workbench-project-tile"

export const WORKBENCH_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "project",
    title: "Private local workspace",
    tile: WorkbenchProjectTile,
    body: "Start private threads tied to any folder on your machine — or jot down quick ideas.",
  },
  {
    key: "agent",
    title: "Run any AI agent",
    tile: WorkbenchAgentTile,
    body: "Pick the AI agent you want for each thread to edit files, run commands, and show clean steps.",
  },
  {
    key: "mention-bot",
    title: "Pull in your bots",
    tile: WorkbenchMentionBotTile,
    body: "Mention any of your bots in a Workbench thread to hand off reviews or get a second opinion.",
  },
] as const

export function WorkbenchHelpGallery({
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
      title="How Workbench works"
      description="Three essentials for private local sessions."
      slides={WORKBENCH_HELP_SLIDES}
      idPrefixBase="workbench-help"
      testId="workbench-help-gallery"
    />
  )
}
