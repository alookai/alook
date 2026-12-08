import { useCallback, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { AccountFixtures } from "../../preview/business-fixtures"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { MessageShareDialog } from "@/components/community/messages/message-share-dialog"
import { SHARE_CARD_WIDTH, ShareCard } from "@/components/community/messages/share-card"
import { useSharePreviewScale } from "@/hooks/community/use-share-preview-scale"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { applyHighlightToRange, clearHighlights, hasHighlights } from "@/lib/community/messages/highlight-range"
import type { Attachment, RenderMsg } from "@/lib/community/models/message"

type ScenarioId = "single" | "thread" | "rich" | "images2" | "images3" | "images4" | "images6" | "richBlocks"

type StoryImageAttachment = Extract<Attachment, { kind: "image" }>

const GALLERY_IMAGES: readonly StoryImageAttachment[] = [
  { kind: "image", name: "continuity.webp", url: "/landing/posters/continuity.webp", thumbnailUrl: "/landing/posters/continuity.webp", contentType: "image/webp", width: 1200, height: 900 },
  { kind: "image", name: "identity.webp", url: "/landing/posters/identity.webp", thumbnailUrl: "/landing/posters/identity.webp", contentType: "image/webp", width: 1200, height: 900 },
  { kind: "image", name: "machine.webp", url: "/landing/posters/machine.webp", thumbnailUrl: "/landing/posters/machine.webp", contentType: "image/webp", width: 1200, height: 900 },
  { kind: "image", name: "mobile.webp", url: "/landing/posters/mobile.webp", thumbnailUrl: "/landing/posters/mobile.webp", contentType: "image/webp", width: 1200, height: 900 },
  { kind: "image", name: "profile.webp", url: "/landing/posters/profile.webp", thumbnailUrl: "/landing/posters/profile.webp", contentType: "image/webp", width: 1200, height: 900 },
  { kind: "image", name: "server.webp", url: "/landing/posters/server.webp", thumbnailUrl: "/landing/posters/server.webp", contentType: "image/webp", width: 1200, height: 900 },
]

const RICH_BLOCKS_MARKDOWN = [
  "Full release summary on [Alook](https://alook.ai) with default-expanded blocks:",
  "",
  "| Surface | Budget | Wrapping | Notes |",
  "| --- | --- | --- | --- |",
  "| Single image | Full resolution | Single column | Crisp for screenshots and text |",
  "| Multi-image grid | Thumbnail reuse | 2-col max 4 tiles | Avoids redundant fetches and overlays overflow count |",
  "| Tables and code | Unclipped height | Locked 560px width | Wraps cleanly inside the share card frame |",
  "",
  "```ts",
  "export function computeShareScale(stageWidth: number, cardWidth = 560): number {",
  "  return stageWidth < cardWidth ? stageWidth / cardWidth : 1",
  "}",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  A[Select messages] --> B[Resolve assets]",
  "  B --> C[Freeze 560px card]",
  "  C --> D[Export PNG]",
  "```",
].join("\n")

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
          "Fixed-width share cards lock the exported card to `560px` so mobile and desktop exports wrap identically.",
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
          "Yes! Try shrinking the viewport to Mobile or Compact above:\n- Typography and padding stay locked to the fixed `560px` width\n- Drag any phrase to highlight it inside the scaled preview",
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
  images2: {
    label: "2 Images",
    messages: [
      {
        id: "story-share-images-2",
        type: "chat",
        seq: 1,
        authorId: "demo-alli",
        authorName: "Alli",
        content: "Two images render side by side in a balanced 2-column row.",
        createdAt: "2026-12-03T06:06:00.000Z",
        grouped: false,
        attachments: [...GALLERY_IMAGES.slice(0, 2)],
      },
    ],
  },
  images3: {
    label: "3 Images",
    messages: [
      {
        id: "story-share-images-3",
        type: "chat",
        seq: 1,
        authorId: "demo-shelly",
        authorName: "Shelly",
        content: "Three images lead with a wide 16:9 hero tile above two 4:3 tiles.",
        createdAt: "2026-12-03T06:07:00.000Z",
        grouped: false,
        attachments: [...GALLERY_IMAGES.slice(0, 3)],
      },
    ],
  },
  images4: {
    label: "4 Images",
    messages: [
      {
        id: "story-share-images-4",
        type: "chat",
        seq: 1,
        authorId: "demo-gus",
        authorName: "Gus",
        content: "Four images arrange into a 2x2 grid.",
        createdAt: "2026-12-03T06:08:00.000Z",
        grouped: false,
        attachments: [...GALLERY_IMAGES.slice(0, 4)],
      },
    ],
  },
  images6: {
    label: "6 Images (+2)",
    messages: [
      {
        id: "story-share-images-6",
        type: "chat",
        seq: 1,
        authorId: "demo-alli",
        authorName: "Alli",
        content: "Six images cap at four tiles and overlay the remaining count on tile four.",
        createdAt: "2026-12-03T06:09:00.000Z",
        grouped: false,
        attachments: [...GALLERY_IMAGES],
      },
    ],
  },
  richBlocks: {
    label: "Rich Blocks",
    messages: [
      {
        id: "story-share-rich-blocks-1",
        type: "chat",
        seq: 1,
        authorId: "demo-gus",
        authorName: "Gus",
        content: RICH_BLOCKS_MARKDOWN,
        createdAt: "2026-12-03T06:10:00.000Z",
        grouped: false,
      },
    ],
  },
}

const PROFILE_IDS = ["demo-alli", "demo-shelly", "demo-gus"]

function ShareCardWorkbench({
  initialViewport = "desktop",
  initialScenario = "thread",
}: {
  initialViewport?: ViewportOption["id"]
  initialScenario?: ScenarioId
}) {
  const [viewportId, setViewportId] = useState<ViewportOption["id"]>(initialViewport)
  const [scenarioId, setScenarioId] = useState<ScenarioId>(initialScenario)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [highlighted, setHighlighted] = useState(false)
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null)
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)

  const profilesByUserId = useCanonicalProfilesByUserId(PROFILE_IDS)
  const scenario = SCENARIOS[scenarioId]
  const viewportWidth = VIEWPORT_OPTIONS.find((item) => item.id === viewportId)?.width ?? 720
  const previewScale = useSharePreviewScale(stageNode, cardNode, SHARE_CARD_WIDTH)
  const scalePercent = Math.round(previewScale.scale * 100)

  const setPreviewStage = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node
    setStageNode(node)
  }, [])

  const readyAssets = useMemo(() => {
    const map = new Map<string, string | null>()
    map.set("content:/icon-512.png", "/icon-512.png")
    for (const image of GALLERY_IMAGES) {
      map.set(`content:${image.url}`, image.url)
      if (image.thumbnailUrl) map.set(`content:${image.thumbnailUrl}`, image.thumbnailUrl)
    }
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Tabs
            value={viewportId}
            onValueChange={(next) => {
              if (next === "desktop" || next === "tablet" || next === "mobile" || next === "compact") {
                setViewportId(next)
              }
            }}
          >
            <TabsList aria-label="Viewport width">
              {VIEWPORT_OPTIONS.map((option) => (
                <TabsTrigger key={option.id} value={option.id} className="gap-1 text-xs">
                  <span>{option.label}</span>
                  <span className="tabular-nums text-muted-foreground">{option.width}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          <Tabs
            value={scenarioId}
            onValueChange={(next) => {
              if (next in SCENARIOS) {
                setScenarioId(next as ScenarioId)
                setHighlighted(false)
              }
            }}
          >
            <TabsList aria-label="Sample message">
              {(Object.keys(SCENARIOS) as ScenarioId[]).map((id) => (
                <TabsTrigger key={id} value={id} className="text-xs">
                  {SCENARIOS[id].label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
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
        className="mx-auto max-w-full"
        style={{ width: `${viewportWidth}px` }}
      >
        <div className="mb-3 flex items-center justify-between text-xs text-muted-foreground">
          <span>Drag text inside the card to highlight</span>
          <span className="tabular-nums">
            Stage {viewportWidth}px ({scalePercent}%)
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
                    width: `${SHARE_CARD_WIDTH}px`,
                    transform: `scale(${previewScale.scale})`,
                    transformOrigin: "top left",
                  }
                : { width: `${SHARE_CARD_WIDTH}px` }}
            >
              <ShareCard
                messages={[...scenario.messages]}
                profilesByUserId={profilesByUserId}
                mode="ready"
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
        <CommunityPreviewNavigation value={false}>
          <Story />
        </CommunityPreviewNavigation>
      </AccountFixtures>
    ),
  ],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Interactive fixed-width (`560px`) ShareCard workbench with proportional viewport scaling, drag-to-highlight, and the live MessageShareDialog backed by modern-screenshot.",
      },
    },
  },
} satisfies Meta<typeof ShareCardWorkbench>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopPreview: Story = {
  args: {
    initialViewport: "desktop",
    initialScenario: "thread",
  },
}

export const MobileScaledPreview: Story = {
  args: {
    initialViewport: "mobile",
    initialScenario: "thread",
  },
}

export const RichMediaCard: Story = {
  args: {
    initialViewport: "tablet",
    initialScenario: "rich",
  },
}

export const MultiImageTwo: Story = {
  args: {
    initialViewport: "desktop",
    initialScenario: "images2",
  },
}

export const MultiImageThree: Story = {
  args: {
    initialViewport: "desktop",
    initialScenario: "images3",
  },
}

export const MultiImageFour: Story = {
  args: {
    initialViewport: "desktop",
    initialScenario: "images4",
  },
}

export const MultiImageOverflowSix: Story = {
  args: {
    initialViewport: "desktop",
    initialScenario: "images6",
  },
}

export const RichBlocksCard: Story = {
  args: {
    initialViewport: "desktop",
    initialScenario: "richBlocks",
  },
}
