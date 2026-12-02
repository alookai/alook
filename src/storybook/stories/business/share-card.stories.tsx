import { useCallback, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { AccountFixtures } from "../../preview/business-fixtures"
import { Button } from "@/components/ui/button"
import { MessageShareDialog } from "@/components/community/messages/message-share-dialog"
import {
  DEFAULT_SHARE_CARD_WIDTH_PRESET,
  SHARE_CARD_WIDTH_PRESETS,
  ShareCard,
  shareCardWidthPx,
  type ShareCardWidthPreset,
} from "@/components/community/messages/share-card"
import { useSharePreviewScale } from "@/hooks/community/use-share-preview-scale"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { applyHighlightToRange, clearHighlights, hasHighlights } from "@/lib/community/highlight-range"
import type { RenderMsg } from "@/lib/community/models/message"
import { cn } from "@/lib/utils"

type ScenarioId = "single" | "thread" | "rich"

type ViewportOption = Readonly<{
  id: "desktop" | "tablet" | "mobile" | "compact"
  label: string
  width: number
}>

const VIEWPORT_OPTIONS: readonly ViewportOption[] = [
  { id: "desktop", label: "Desktop", width: 720 },
  { id: "tablet", label: "Tablet", width: 500 },
  { id: "mobile", label: "Mobile", width: 360 },
  { id: "compact", label: "Compact", width: 320 },
] as const

const SCENARIOS: Record<ScenarioId, { label: string; messages: readonly RenderMsg[] }> = {
  single: {
    label: "Single",
    messages: [
      {
        id: "story-share-single-1",
        type: "chat",
        seq: 1,
        authorId: "demo-alli",
        authorName: "Alli",
        content:
          "Fixed-width share presets lock the exported card to `420px`, `560px`, or `680px` so mobile and desktop exports wrap identically.",
        createdAt: "2026-12-03T06:00:00.000Z",
        grouped: false,
        reactions: [
          { emoji: "✨", count: 4, me: true, userIds: ["demo-gus", "demo-alli"] },
          { emoji: "🔥", count: 2, me: false, userIds: ["demo-shelly"] },
        ],
      },
    ],
  },
  thread: {
    label: "Thread",
    messages: [
      {
        id: "story-share-thread-1",
        type: "chat",
        seq: 1,
        authorId: "demo-alli",
        authorName: "Alli",
        replyTo: {
          id: "story-share-origin",
          authorId: "demo-gus",
          authorName: "Gus",
          text: "Can we make share images consistent across phones and desktop?",
        },
        content:
          "Yes! Try switching between **Narrow (420)**, **Standard (560)**, and **Wide (680)** above, or shrinking the viewport to Mobile:\n- Typography and padding stay locked to the chosen width\n- Drag any phrase to highlight it — switching presets keeps your highlight",
        createdAt: "2026-12-03T06:02:00.000Z",
        grouped: false,
      },
      {
        id: "story-share-thread-2",
        type: "chat",
        seq: 2,
        authorId: "demo-shelly",
        authorName: "Shelly",
        content:
          "And when exporting via `modern-screenshot`, the PNG renders at the unscaled `2x` fixed pixel width with the die-cut sticker frame intact.",
        createdAt: "2026-12-03T06:03:00.000Z",
        grouped: false,
        reactions: [{ emoji: "👏", count: 3, me: true, userIds: ["demo-gus", "demo-alli", "demo-shelly"] }],
      },
    ],
  },
  rich: {
    label: "Rich + Image",
    messages: [
      {
        id: "story-share-rich-1",
        type: "chat",
        seq: 1,
        authorId: "demo-gus",
        authorName: "Gus",
        content:
          "Preview scaling keeps wide cards legible inside narrow viewports without adding dead vertical scroll space:\n\n```ts\nconst scale = stageWidth < cardWidth ? stageWidth / cardWidth : 1\n```",
        createdAt: "2026-12-03T06:05:00.000Z",
        grouped: false,
        attachments: [
          {
            kind: "image",
            name: "alook-preview.png",
            url: "/icon-512.png",
            contentType: "image/png",
            sizeBytes: 184320,
            width: 512,
            height: 512,
          },
        ],
      },
    ],
  },
}

const PROFILE_IDS = ["demo-alli", "demo-shelly", "demo-gus"]

function ShareCardWorkbench({
  initialPreset = DEFAULT_SHARE_CARD_WIDTH_PRESET,
  initialViewport = "desktop",
  initialScenario = "thread",
}: {
  initialPreset?: ShareCardWidthPreset
  initialViewport?: ViewportOption["id"]
  initialScenario?: ScenarioId
}) {
  const [preset, setPreset] = useState<ShareCardWidthPreset>(initialPreset)
  const [viewportId, setViewportId] = useState<ViewportOption["id"]>(initialViewport)
  const [scenarioId, setScenarioId] = useState<ScenarioId>(initialScenario)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [highlighted, setHighlighted] = useState(false)
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null)
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)

  const profilesByUserId = useCanonicalProfilesByUserId(PROFILE_IDS)
  const scenario = SCENARIOS[scenarioId]
  const cardWidth = shareCardWidthPx(preset)
  const viewportWidth = VIEWPORT_OPTIONS.find((item) => item.id === viewportId)?.width ?? 720
  const previewScale = useSharePreviewScale(stageNode, cardNode, cardWidth)
  const scalePercent = Math.round(previewScale.scale * 100)

  const setPreviewStage = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node
    setStageNode(node)
  }, [])

  const readyAssets = useMemo(() => {
    const map = new Map<string, string | null>()
    map.set("content:/icon-512.png", "/icon-512.png")
    return map
  }, [])

  const onMouseUp = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null
    const body = target?.closest<HTMLElement>("[data-share-body-id]")
    if (!body || !stageRef.current?.contains(body)) return
    const selection = window.getSelection?.()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (!body.contains(range.commonAncestorContainer)) return
    const added = applyHighlightToRange(body, range)
    selection.removeAllRanges()
    if (added > 0) setHighlighted(true)
  }, [])

  const resetHighlights = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    for (const body of stage.querySelectorAll<HTMLElement>("[data-share-body-id]")) {
      clearHighlights(body)
    }
    setHighlighted(
      [...stage.querySelectorAll<HTMLElement>("[data-share-body-id]")].some((body) => hasHighlights(body)),
    )
  }, [])

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card p-3 shadow-(--e1)">
        <div className="flex flex-wrap items-center gap-3">
          <div role="radiogroup" aria-label="Card width" className="inline-flex items-center gap-0.5 rounded-lg bg-muted/70 p-0.5">
            {SHARE_CARD_WIDTH_PRESETS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={preset === option.id}
                onClick={() => setPreset(option.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  preset === option.id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{option.label}</span>
                <span className="tabular-nums opacity-70">{option.width}</span>
              </button>
            ))}
          </div>

          <div role="radiogroup" aria-label="Viewport width" className="inline-flex items-center gap-0.5 rounded-lg bg-muted/70 p-0.5">
            {VIEWPORT_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={viewportId === option.id}
                onClick={() => setViewportId(option.id)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                  viewportId === option.id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{option.label}</span>
                <span className="tabular-nums opacity-70">{option.width}</span>
              </button>
            ))}
          </div>

          <div role="radiogroup" aria-label="Sample message" className="inline-flex items-center gap-0.5 rounded-lg bg-muted/70 p-0.5">
            {(Object.keys(SCENARIOS) as ScenarioId[]).map((id) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={scenarioId === id}
                onClick={() => {
                  setScenarioId(id)
                  setHighlighted(false)
                }}
                className={cn(
                  "rounded-md px-2 py-1 text-xs font-medium transition-colors",
                  scenarioId === id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {SCENARIOS[id].label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {highlighted && (
            <Button variant="ghost" size="sm" onClick={resetHighlights}>
              Reset highlight
            </Button>
          )}
          <Button size="sm" onClick={() => setDialogOpen(true)}>
            Open share dialog
          </Button>
        </div>
      </div>

      <div
        className="mx-auto max-w-full rounded-2xl border border-border/70 bg-muted/40 p-4 shadow-(--e1)"
        style={{ width: `${viewportWidth}px` }}
      >
        <div className="mb-3 flex items-center justify-between text-xs text-muted-foreground">
          <span>Drag text inside the card to highlight</span>
          <span className="tabular-nums">
            Stage {viewportWidth}px · Card {cardWidth}px ({scalePercent}%)
          </span>
        </div>

        <div ref={setPreviewStage} onMouseUp={onMouseUp} className="w-full min-w-0">
          <div
            className="relative mx-auto shrink-0"
            style={{
              width: `${previewScale.scaledWidth}px`,
              ...(previewScale.scaledHeight !== null ? { height: `${previewScale.scaledHeight}px` } : {}),
            }}
          >
            <div
              style={previewScale.scale < 1
                ? {
                    width: `${cardWidth}px`,
                    transform: `scale(${previewScale.scale})`,
                    transformOrigin: "top left",
                  }
                : { width: `${cardWidth}px` }}
            >
              <ShareCard
                messages={[...scenario.messages]}
                profilesByUserId={profilesByUserId}
                mode="ready"
                width={cardWidth}
                resolvedAssets={readyAssets}
                cardRef={setCardNode}
              />
            </div>
          </div>
        </div>
      </div>

      <MessageShareDialog
        m={[...scenario.messages]}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/Share card",
  component: ShareCardWorkbench,
  tags: ["autodocs", "ai-generated"],
  decorators: [
    (Story) => (
      <AccountFixtures>
        <Story />
      </AccountFixtures>
    ),
  ],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Interactive ShareCard fixed-width preset workbench (`420px` Narrow, `560px` Standard, `680px` Wide) with proportional viewport scaling, drag-to-highlight preservation across preset changes, and the live MessageShareDialog backed by modern-screenshot.",
      },
    },
  },
} satisfies Meta<typeof ShareCardWorkbench>

export default meta
type Story = StoryObj<typeof meta>

export const InteractivePresets: Story = {
  args: {
    initialPreset: "standard",
    initialViewport: "desktop",
    initialScenario: "thread",
  },
}

export const MobileScaledPreview: Story = {
  args: {
    initialPreset: "standard",
    initialViewport: "mobile",
    initialScenario: "thread",
  },
}

export const WideRichCard: Story = {
  args: {
    initialPreset: "wide",
    initialViewport: "tablet",
    initialScenario: "rich",
  },
}
