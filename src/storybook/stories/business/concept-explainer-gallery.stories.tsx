import { useState, type ComponentType } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { HelpCircle } from "../../../web/src/components/icons/lucide"
import { Button } from "../../../web/src/components/ui/button"
import { IconButton } from "../../../web/src/components/ui/icon-button"
import {
  AGENT_HELP_SLIDES,
  AgentHelpGallery,
} from "../../../web/src/components/community/onboarding-tiles/agent-help-gallery"
import {
  BOT_PRIVACY_HELP_SLIDES,
  BotPrivacyHelpGallery,
} from "../../../web/src/components/community/onboarding-tiles/bot-privacy-help-gallery"
import {
  MACHINE_HELP_SLIDES,
  MachineHelpGallery,
} from "../../../web/src/components/community/onboarding-tiles/machine-help-gallery"
import type { HelpGallerySlide } from "../../../web/src/components/community/onboarding-tiles/help-gallery-dialog"
import styles from "../../../web/src/components/community/onboarding-tiles/onboarding-tiles.module.css"
import { cn } from "../../../web/src/lib/utils"

type GalleryKind = "machines" | "bots" | "bot-privacy"

const GALLERY_META: Record<
  GalleryKind,
  {
    title: string
    subtitle: string
    helpLabel: string
    ctaLabel: string
    Gallery: ComponentType<{ open: boolean; onOpenChange: (open: boolean) => void }>
  }
> = {
  machines: {
    title: "Machines",
    subtitle: "2 of 5 connected",
    helpLabel: "How machines work",
    ctaLabel: "Connect a machine",
    Gallery: MachineHelpGallery,
  },
  bots: {
    title: "My Bots",
    subtitle: "3 of 10 active",
    helpLabel: "How bots work",
    ctaLabel: "Create bot",
    Gallery: AgentHelpGallery,
  },
  "bot-privacy": {
    title: "Bot privacy",
    subtitle: "Server defaults & per-bot permissions",
    helpLabel: "How bot permissions work",
    ctaLabel: "Save",
    Gallery: BotPrivacyHelpGallery,
  },
}

function TileGridShowcase({
  heading,
  subtitle,
  slides,
  idPrefix,
  columns = 2,
}: {
  heading: string
  subtitle: string
  slides: readonly HelpGallerySlide[]
  idPrefix: string
  columns?: 2 | 3
}) {
  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div className="mx-auto flex max-w-5xl flex-col gap-5">
        <header className="flex flex-col gap-1">
          <h1 className="font-heading text-xl font-semibold tracking-tight">{heading}</h1>
          <p className="text-sm text-muted-foreground">{subtitle}</p>
        </header>
        <div
          className={cn(
            "grid gap-4",
            columns === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-1 sm:grid-cols-2",
          )}
        >
          {slides.map((slide, idx) => {
            const Tile = slide.tile
            return (
              <article
                key={slide.key}
                data-testid={`tile-card-${slide.key}`}
                className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4"
              >
                <div className={cn(styles.stage, "overflow-hidden rounded-xl border border-border/70")}>
                  <div className="aspect-200/130 w-full">
                    <Tile idPrefix={`${idPrefix}-${slide.key}`} />
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-medium text-foreground">{slide.title}</h2>
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {idx + 1}/{slides.length}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{slide.body}</p>
                </div>
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function InteractiveGalleryHarness({
  kind,
  defaultOpen = true,
}: {
  kind: GalleryKind
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const { title, subtitle, helpLabel, ctaLabel, Gallery } = GALLERY_META[kind]

  return (
    <div className="flex min-h-screen flex-col bg-background p-6 text-foreground">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
        <header className="flex items-center justify-between gap-4 border-b border-border/60 pb-4">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h1 className="text-xl font-medium text-foreground">{title}</h1>
            <p className="text-xs text-muted-foreground">{subtitle}</p>
          </div>
          <div className="flex items-center gap-1">
            <IconButton
              variant="ghost"
              size="icon"
              tooltip={helpLabel}
              aria-label={helpLabel}
              onClick={() => setOpen(true)}
              className="text-muted-foreground hover:text-foreground max-sm:after:-inset-1.5"
            >
              <HelpCircle className="size-5" />
            </IconButton>
            <Button size="sm">{ctaLabel}</Button>
          </div>
        </header>
      </div>
      <Gallery open={open} onOpenChange={setOpen} />
    </div>
  )
}

const meta = {
  title: "Web/Business/Concept Explainer Gallery",
  component: InteractiveGalleryHarness,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof InteractiveGalleryHarness>

export default meta
type Story = StoryObj<typeof meta>

export const MachinesTilesGrid: Story = {
  args: { kind: "machines" },
  render: () => (
    <TileGridShowcase
      heading="How machines work"
      subtitle="Four essentials for connecting your computers."
      slides={MACHINE_HELP_SLIDES}
      idPrefix="sb-machines"
      columns={2}
    />
  ),
}

export const BotsTilesGrid: Story = {
  args: { kind: "bots" },
  render: () => (
    <TileGridShowcase
      heading="How your bots work"
      subtitle="Five things your bots can do for you."
      slides={AGENT_HELP_SLIDES}
      idPrefix="sb-bots"
      columns={3}
    />
  ),
}

export const MachinesHelpDialog: Story = {
  args: { kind: "machines", defaultOpen: true },
}

export const BotsHelpDialog: Story = {
  args: { kind: "bots", defaultOpen: true },
}

export const BotPrivacyTilesGrid: Story = {
  args: { kind: "bot-privacy" },
  render: () => (
    <TileGridShowcase
      heading="How bot permissions work"
      subtitle="Three server permissions that keep your bots working the way you want."
      slides={BOT_PRIVACY_HELP_SLIDES}
      idPrefix="sb-bot-privacy"
      columns={3}
    />
  ),
}

export const BotPrivacyHelpDialog: Story = {
  args: { kind: "bot-privacy", defaultOpen: true },
}
