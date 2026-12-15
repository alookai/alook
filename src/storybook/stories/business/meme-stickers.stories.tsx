import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, waitFor } from "storybook/test"
import { http } from "msw"
import { useLayoutEffect, useRef, useState } from "react"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"
import { Button } from "@/components/ui/button"
import { ComposerView } from "@/components/community/messages/composer/composer-view"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { MemesPopoverContent } from "@/components/community/messages/composer/memes-popover-content"
import { ImageLightbox } from "@/components/community/messages/media/image-lightbox"
import { Message } from "@/components/community/messages/message"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import type { CommunityMemeResource } from "@/lib/community/memes/types"
import type { Attachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"

function makeAlookStickerDataUrl(accent: string, badge: string, eyeOffset = 0): string {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">',
    '<g>',
    '<circle cx="160" cy="172" r="112" fill="#FFFDF8" stroke="#E2D7C3" stroke-width="6"/>',
    `<circle cx="160" cy="172" r="96" fill="${accent}" stroke="#1F1A15" stroke-width="8"/>`,
    '<ellipse cx="142" cy="156" rx="18" ry="22" fill="#FFFDF8" stroke="#1F1A15" stroke-width="5"/>',
    '<ellipse cx="188" cy="156" rx="18" ry="22" fill="#FFFDF8" stroke="#1F1A15" stroke-width="5"/>',
    `<circle cx="${147 + eyeOffset}" cy="158" r="8" fill="#1F1A15"/>`,
    `<circle cx="${193 + eyeOffset}" cy="158" r="8" fill="#1F1A15"/>`,
    '<path d="M138 198 Q165 220 192 198" fill="none" stroke="#1F1A15" stroke-width="7" stroke-linecap="round"/>',
    '<rect x="92" y="34" width="136" height="44" rx="22" fill="#FFFDF8" stroke="#1F1A15" stroke-width="6"/>',
    `<text x="160" y="64" text-anchor="middle" font-family="ui-sans-serif,system-ui,sans-serif" font-size="22" font-weight="800" fill="#1F1A15">${badge}</text>`,
    "</g>",
    "</svg>",
  ].join("")
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

const STORY_MEMES: CommunityMemeResource[] = [
  {
    id: "sb-meme-cooking",
    attachmentId: "att-sb-cooking",
    sourceHash: "hash-cooking",
    tag: "cooking",
    contentType: "image/gif",
    size: 142_000,
    width: 320,
    height: 320,
    url: makeAlookStickerDataUrl("#FF9915", "COOKING", 2),
    thumbnailUrl: makeAlookStickerDataUrl("#FF9915", "COOKING", 0),
    displayMode: "sticker",
    lastUsedAt: 1765797000000,
    createdAt: 1765792800000,
  },
  {
    id: "sb-meme-lgtm",
    attachmentId: "att-sb-lgtm",
    sourceHash: "hash-lgtm",
    tag: "lgtm",
    contentType: "image/gif",
    size: 138_000,
    width: 320,
    height: 320,
    url: makeAlookStickerDataUrl("#6F9A72", "LGTM", 1),
    thumbnailUrl: makeAlookStickerDataUrl("#6F9A72", "LGTM", 0),
    displayMode: "sticker",
    lastUsedAt: 1765796880000,
    createdAt: 1765792860000,
  },
  {
    id: "sb-meme-tea",
    attachmentId: "att-sb-tea",
    sourceHash: "hash-tea",
    tag: "tea",
    contentType: "image/gif",
    size: 156_000,
    width: 320,
    height: 320,
    url: makeAlookStickerDataUrl("#3D67A8", "SIP TEA", -1),
    thumbnailUrl: makeAlookStickerDataUrl("#3D67A8", "SIP TEA", 0),
    displayMode: "sticker",
    lastUsedAt: 1765796760000,
    createdAt: 1765792920000,
  },
  {
    id: "sb-meme-think",
    attachmentId: "att-sb-think",
    sourceHash: "hash-think",
    tag: "thinking",
    contentType: "image/webp",
    size: 38_000,
    width: 320,
    height: 320,
    url: makeAlookStickerDataUrl("#E6A23C", "IDEA!", 3),
    thumbnailUrl: null,
    displayMode: "sticker",
    lastUsedAt: 1765796640000,
    createdAt: 1765792980000,
  },
  {
    id: "sb-meme-ship",
    attachmentId: "att-sb-ship",
    sourceHash: "hash-ship",
    tag: "ship",
    contentType: "image/gif",
    size: 164_000,
    width: 320,
    height: 320,
    url: makeAlookStickerDataUrl("#C44D3B", "SHIP IT", 2),
    thumbnailUrl: makeAlookStickerDataUrl("#C44D3B", "SHIP IT", 0),
    displayMode: "sticker",
    lastUsedAt: 1765796520000,
    createdAt: 1765793040000,
  },
  {
    id: "sb-meme-yay",
    attachmentId: "att-sb-yay",
    sourceHash: "hash-yay",
    tag: "party",
    contentType: "image/webp",
    size: 41_000,
    width: 320,
    height: 320,
    url: makeAlookStickerDataUrl("#9A6BB7", "YAY!", 0),
    thumbnailUrl: null,
    displayMode: "sticker",
    lastUsedAt: 1765796400000,
    createdAt: 1765793100000,
  },
]

const MOBILE_KEYBOARD_MEMES: CommunityMemeResource[] = [
  ...STORY_MEMES,
  {
    ...STORY_MEMES[0]!,
    id: "sb-meme-coffee",
    attachmentId: "att-sb-coffee",
    sourceHash: "hash-coffee",
    tag: "coffee",
    url: makeAlookStickerDataUrl("#D67D3E", "COFFEE", 1),
    thumbnailUrl: makeAlookStickerDataUrl("#D67D3E", "COFFEE", 0),
    lastUsedAt: 1765796300000,
  },
  {
    ...STORY_MEMES[1]!,
    id: "sb-meme-nice",
    attachmentId: "att-sb-nice",
    sourceHash: "hash-nice",
    tag: "nice",
    url: makeAlookStickerDataUrl("#4D8B6F", "NICE!", -1),
    thumbnailUrl: makeAlookStickerDataUrl("#4D8B6F", "NICE!", 0),
    lastUsedAt: 1765796200000,
  },
  {
    ...STORY_MEMES[2]!,
    id: "sb-meme-deploy",
    attachmentId: "att-sb-deploy",
    sourceHash: "hash-deploy",
    tag: "deploy",
    url: makeAlookStickerDataUrl("#4A6FA5", "DEPLOY", 2),
    thumbnailUrl: makeAlookStickerDataUrl("#4A6FA5", "DEPLOY", 0),
    lastUsedAt: 1765796100000,
  },
  {
    ...STORY_MEMES[3]!,
    id: "sb-meme-wait",
    attachmentId: "att-sb-wait",
    sourceHash: "hash-wait",
    tag: "wait",
    url: makeAlookStickerDataUrl("#C9963B", "HMM...", 0),
    thumbnailUrl: null,
    lastUsedAt: 1765796000000,
  },
  {
    ...STORY_MEMES[4]!,
    id: "sb-meme-rocket",
    attachmentId: "att-sb-rocket",
    sourceHash: "hash-rocket",
    tag: "rocket",
    url: makeAlookStickerDataUrl("#B84739", "LAUNCH", 1),
    thumbnailUrl: makeAlookStickerDataUrl("#B84739", "LAUNCH", 0),
    lastUsedAt: 1765795900000,
  },
  {
    ...STORY_MEMES[5]!,
    id: "sb-meme-cheers",
    attachmentId: "att-sb-cheers",
    sourceHash: "hash-cheers",
    tag: "cheers",
    url: makeAlookStickerDataUrl("#845EA3", "CHEERS", -1),
    thumbnailUrl: null,
    lastUsedAt: 1765795800000,
  },
]

function createMemeMswHandlers(memes: CommunityMemeResource[]) {
  return [
    http.get("*/api/community/memes", () => communityJson({ memes })),
    http.post("*/api/community/memes", async ({ request }) => {
      const contentType = request.headers.get("content-type") ?? ""
      if (contentType.includes("application/json")) {
        const body = (await request.json().catch(() => ({}))) as { sourceAttachmentId?: string }
        const found = memes.find((m) => m.attachmentId === body.sourceAttachmentId) ?? memes[0]!
        return communityJson({
          meme: {
            ...found,
            id: `collected-${Date.now()}`,
            attachmentId: body.sourceAttachmentId ?? found.attachmentId,
          },
          deduped: false,
        }, { status: 201 })
      }
      return communityJson({
        meme: {
          ...memes[0]!,
          id: `uploaded-${Date.now()}`,
          createdAt: Date.now(),
        },
        deduped: false,
      }, { status: 201 })
    }),
    http.patch("*/api/community/memes/:id", async ({ params, request }) => {
      const body = (await request.json().catch(() => ({}))) as { tag?: string }
      const existing = memes.find((m) => m.id === params.id) ?? memes[0]!
      return communityJson({ meme: { ...existing, tag: body.tag ?? "" } })
    }),
    http.delete("*/api/community/memes/:id", ({ params }) =>
      communityJson({ deleted: true, id: String(params.id ?? "") }),
    ),
    ...previewNetworkHandlers,
  ]
}

const memeMswHandlers = createMemeMswHandlers(STORY_MEMES)
const mobileKeyboardMemeMswHandlers = createMemeMswHandlers(MOBILE_KEYBOARD_MEMES)

const noop = () => {}

function ComposerOptionAWorkbench() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [hasDraft, setHasDraft] = useState(false)
  const [sentMessages, setSentMessages] = useState<RenderMsg[]>([
    {
      id: "sb-msg-1",
      type: "chat",
      authorName: "Cecilia",
      content: "Backend contract locked — ready to ship!",
      grouped: false,
    },
    {
      id: "sb-msg-2",
      type: "chat",
      authorName: "Alli",
      content: "",
      grouped: false,
      attachments: [
        {
          id: "att-sb-cooking",
          kind: "image",
          name: "cooking.gif",
          url: STORY_MEMES[0]!.url,
          thumbnailUrl: STORY_MEMES[0]!.thumbnailUrl ?? undefined,
          contentType: "image/gif",
          width: 320,
          height: 320,
          displayMode: "sticker",
        },
      ],
    },
  ])
  const [preview, setPreview] = useState<ImagePreview | null>(null)

  const handleSelectMeme = (meme: CommunityMemeResource) => {
    const sticker: Attachment = {
      id: meme.attachmentId,
      kind: "image",
      name: `${meme.tag ?? "sticker"}.gif`,
      url: meme.url,
      thumbnailUrl: meme.thumbnailUrl ?? undefined,
      contentType: meme.contentType,
      width: meme.width ?? 320,
      height: meme.height ?? 320,
      displayMode: "sticker",
    }
    setSentMessages((current) => [
      ...current,
      {
        id: `sb-msg-${current.length + 1}`,
        type: "chat",
        authorName: "Gus",
        content: "",
        grouped: false,
        attachments: [sticker],
      },
    ])
  }

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-4">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>Option A: empty composer shows Sticker; typing switches back to Send.</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setHasDraft((value) => !value)}
        >
          {hasDraft ? "Clear draft" : "Simulate typing"}
        </Button>
      </div>

      <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-background p-3">
        {sentMessages.map((msg) => (
          <Message
            key={msg.id}
            m={msg}
            onCopy={noop}
            onPreviewImage={setPreview}
          />
        ))}
      </div>

      <ComposerView
        isForumThreadBody={false}
        dragging={false}
        onDragEnter={noop}
        onDragLeave={noop}
        onDragOver={noop}
        onDrop={noop}
        mentionPopup={EMPTY_MENTION_STATE}
        mentionPresentation={{ status: "ready" }}
        channelRefPopup={EMPTY_CHANNEL_REF_STATE}
        pendingFiles={[]}
        removePendingFile={noop}
        fileInputRef={fileInputRef}
        onFileSelect={noop}
        editor={null}
        editorContent={
          <div className="min-h-6 text-base chat-input-line-height">
            {hasDraft ? (
              <span className="text-foreground">Shipping this PR right now</span>
            ) : (
              <span className="text-muted-foreground">Message /gus-issues</span>
            )}
          </div>
        }
        hideAttach={false}
        showSend={true}
        sendDisabled={!hasDraft}
        memesTriggerVisible={!hasDraft}
        onSend={() => setHasDraft(false)}
        onUploadFile={noop}
        onSelectMeme={handleSelectMeme}
      />
      <ImageLightbox image={preview} onClose={() => setPreview(null)} />
    </div>
  )
}

function MemesPopoverSurfaceShowcase() {
  const [lastPicked, setLastPicked] = useState<string | null>(null)
  return (
    <div className="mx-auto flex max-w-md flex-col items-end gap-3 p-6">
      <div
        data-slot="popover-content"
        className="w-auto overflow-hidden rounded-[20px] border border-border shadow-(--e2)"
      >
        <MemesPopoverContent
          onSelectMeme={(meme) => setLastPicked(meme.tag ?? meme.id)}
          onClose={noop}
        />
      </div>
      {lastPicked && (
        <p className="text-xs text-muted-foreground">Sent sticker: #{lastPicked}</p>
      )}
    </div>
  )
}

function StickerMessagesShowcase({ narrow = false }: { narrow?: boolean }) {
  const [preview, setPreview] = useState<ImagePreview | null>(null)
  const stickerMsg: RenderMsg = {
    id: "sb-sticker-row",
    type: "chat",
    authorName: "Alli",
    content: "",
    grouped: false,
    attachments: [
      {
        id: "att-sb-lgtm",
        kind: "image",
        name: "alook-lgtm.gif",
        url: STORY_MEMES[1]!.url,
        thumbnailUrl: STORY_MEMES[1]!.thumbnailUrl ?? undefined,
        contentType: "image/gif",
        width: 320,
        height: 320,
        displayMode: "sticker",
      },
    ],
  }
  const photoMsg: RenderMsg = {
    id: "sb-photo-row",
    type: "chat",
    authorName: "Cecilia",
    content: "Regular photo attachment stays framed for contrast:",
    grouped: false,
    attachments: [
      {
        id: "att-sb-photo",
        kind: "image",
        name: "continuity.webp",
        url: "/landing/posters/continuity.webp",
        contentType: "image/webp",
        width: 1200,
        height: 900,
      },
    ],
  }
  return (
    <div className={narrow ? "mx-auto w-93.75 max-w-full p-3" : "mx-auto max-w-xl p-4"}>
      <div className="flex flex-col gap-2 rounded-xl border border-border/60 bg-background p-3">
        <Message m={stickerMsg} onCopy={noop} onPreviewImage={setPreview} />
        <Message m={photoMsg} onCopy={noop} onPreviewImage={setPreview} />
      </div>
      <ImageLightbox image={preview} onClose={() => setPreview(null)} />
    </div>
  )
}

const meta = {
  title: "Web/Business/Meme Stickers",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: {
    msw: { handlers: memeMswHandlers },
    docs: {
      description: {
        component:
          "Minimal Alook Meme/GIF Stickers: Option A empty-composer Sticker trigger, pure Memes popover (static first-frame + hover GIF preview + tag search + 1-click send), frameless <= 160px sticker message rendering, and 1-click Save flows.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const ComposerOptionALight: Story = {
  render: () => <ComposerOptionAWorkbench />,
}

export const ComposerOptionADark: Story = {
  globals: { theme: "dark" },
  render: () => <ComposerOptionAWorkbench />,
}

export const MemesPopoverLight: Story = {
  render: () => <MemesPopoverSurfaceShowcase />,
}

export const MemesPopoverDark: Story = {
  globals: { theme: "dark" },
  render: () => <MemesPopoverSurfaceShowcase />,
}

export const StickerMessagesLight: Story = {
  render: () => <StickerMessagesShowcase />,
}

export const StickerMessagesDark: Story = {
  globals: { theme: "dark" },
  render: () => <StickerMessagesShowcase />,
}

const KEYBOARD_ROWS = [
  ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
  ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
  ["z", "x", "c", "v", "b", "n", "m"],
] as const

function MobileKeyboardOpenShowcase() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [sentCount, setSentCount] = useState(0)

  useLayoutEffect(() => {
    const root = document.documentElement
    const prevTop = root.style.getPropertyValue("--app-safe-area-top")
    const prevKbBottom = root.style.getPropertyValue("--alook-keyboard-bottom")
    root.style.setProperty("--app-safe-area-top", "59px")
    root.style.setProperty("--alook-keyboard-bottom", "316px")
    window.dispatchEvent(new Event("alook:keyboard-change"))
    return () => {
      if (prevTop) root.style.setProperty("--app-safe-area-top", prevTop)
      else root.style.removeProperty("--app-safe-area-top")
      if (prevKbBottom) root.style.setProperty("--alook-keyboard-bottom", prevKbBottom)
      else root.style.removeProperty("--alook-keyboard-bottom")
      window.dispatchEvent(new Event("alook:keyboard-change"))
    }
  }, [])

  const chatMessages: RenderMsg[] = [
    {
      id: "kb-msg-1",
      type: "chat",
      authorName: "Cecilia",
      content: "Backend contract locked — ready to ship!",
      grouped: false,
    },
    {
      id: "kb-msg-2",
      type: "chat",
      authorName: "Alli",
      content: "",
      grouped: false,
      attachments: [
        {
          id: "att-sb-cooking",
          kind: "image",
          name: "cooking.gif",
          url: STORY_MEMES[0]!.url,
          thumbnailUrl: STORY_MEMES[0]!.thumbnailUrl ?? undefined,
          contentType: "image/gif",
          width: 320,
          height: 320,
          displayMode: "sticker",
        },
      ],
    },
  ]

  return (
    <div
      data-slot="mobile-keyboard-frame"
      className="relative mx-auto flex h-[min(844px,100dvh)] w-97.5 max-w-full flex-col overflow-hidden bg-background text-foreground shadow-sm"
    >
      <div
        aria-hidden="true"
        data-slot="mobile-status-bar"
        className="flex h-14.75 shrink-0 items-center justify-between px-6 pt-2 text-xs font-semibold"
      >
        <span>9:41</span>
        <span className="h-7 w-28 rounded-full bg-black ring-1 ring-transparent dark:ring-white/15" />
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <span>5G</span>
          <span className="inline-block h-3 w-5 rounded-xs border border-current p-0.5">
            <span className="block size-full rounded-[1px] bg-current" />
          </span>
        </span>
      </div>

      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border/60 px-4">
        <div className="flex items-center gap-1.5 text-sm font-semibold">
          <span className="text-muted-foreground">#</span>
          <span>gus-issues</span>
        </div>
        <span className="text-xs text-muted-foreground">
          {sentCount > 0 ? `Sent ${sentCount}` : "Mobile keyboard QA"}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden px-3 py-2">
        <div className="flex flex-col gap-1">
          {chatMessages.map((msg) => (
            <Message key={msg.id} m={msg} onCopy={noop} />
          ))}
        </div>
      </div>

      <div data-slot="mobile-keyboard-composer" className="shrink-0 bg-background">
        <ComposerView
          isForumThreadBody={false}
          dragging={false}
          onDragEnter={noop}
          onDragLeave={noop}
          onDragOver={noop}
          onDrop={noop}
          mentionPopup={EMPTY_MENTION_STATE}
          mentionPresentation={{ status: "ready" }}
          channelRefPopup={EMPTY_CHANNEL_REF_STATE}
          pendingFiles={[]}
          removePendingFile={noop}
          fileInputRef={fileInputRef}
          onFileSelect={noop}
          editor={null}
          editorContent={
            <div className="min-h-6 text-base chat-input-line-height">
              <span className="text-muted-foreground">Message #gus-issues</span>
            </div>
          }
          hideAttach={false}
          showSend={true}
          sendDisabled={true}
          memesTriggerVisible={true}
          outerClassName="relative px-3 pb-2 pt-1"
          onSend={noop}
          onUploadFile={noop}
          onSelectMeme={() => setSentCount((count) => count + 1)}
        />
      </div>

      <div
        aria-hidden="true"
        data-slot="mobile-soft-keyboard"
        className="flex h-79 shrink-0 flex-col border-t border-border/70 bg-muted/95 px-1.5 pt-1.5 pb-2 select-none"
      >
        <div className="mb-2 flex items-center justify-around border-b border-border/50 pb-1.5 text-xs text-muted-foreground">
          <span>“cooking”</span>
          <span className="h-3.5 w-px bg-border" />
          <span>lgtm</span>
          <span className="h-3.5 w-px bg-border" />
          <span>ship</span>
        </div>

        <div className="flex flex-1 flex-col justify-between gap-2 px-0.5">
          <div className="grid grid-cols-10 gap-1">
            {KEYBOARD_ROWS[0].map((key) => (
              <span
                key={key}
                className="flex h-10.5 items-center justify-center rounded-md bg-background text-base font-normal text-foreground shadow-xs"
              >
                {key}
              </span>
            ))}
          </div>
          <div className="mx-4 grid grid-cols-9 gap-1">
            {KEYBOARD_ROWS[1].map((key) => (
              <span
                key={key}
                className="flex h-10.5 items-center justify-center rounded-md bg-background text-base font-normal text-foreground shadow-xs"
              >
                {key}
              </span>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <span className="flex h-10.5 w-10.5 shrink-0 items-center justify-center rounded-md bg-border/60 text-sm text-foreground">
              ⇧
            </span>
            <div className="grid flex-1 grid-cols-7 gap-1">
              {KEYBOARD_ROWS[2].map((key) => (
                <span
                  key={key}
                  className="flex h-10.5 items-center justify-center rounded-md bg-background text-base font-normal text-foreground shadow-xs"
                >
                  {key}
                </span>
              ))}
            </div>
            <span className="flex h-10.5 w-10.5 shrink-0 items-center justify-center rounded-md bg-border/60 text-sm text-foreground">
              ⌫
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="flex h-10.5 w-14 shrink-0 items-center justify-center rounded-md bg-border/60 text-xs font-medium text-foreground">
              123
            </span>
            <span className="flex h-10.5 flex-1 items-center justify-center rounded-md bg-background text-sm text-muted-foreground shadow-xs">
              space
            </span>
            <span className="flex h-10.5 w-22 shrink-0 items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground shadow-xs">
              Search
            </span>
          </div>
        </div>

        <div className="mt-3 flex justify-center">
          <span className="h-1.25 w-33 rounded-full bg-foreground/75" />
        </div>
      </div>
    </div>
  )
}

async function assertMobileKeyboardMemesGeometry(canvasElement: HTMLElement) {
  const trigger = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.composerMemesTrigger}"]`)
  await expect(trigger).not.toBeNull()
  await userEvent.click(trigger!)

  await waitFor(async () => {
    const grid = document.querySelector<HTMLElement>(`[data-testid="${tid.memesGrid}"]`)
    await expect(grid).not.toBeNull()
  })

  const searchInput = document.querySelector<HTMLInputElement>(`[data-testid="${tid.memesSearchInput}"]`)
  await expect(searchInput).not.toBeNull()
  await userEvent.click(searchInput!)
  await expect(document.activeElement).toBe(searchInput)

  await waitFor(async () => {
    const frame = canvasElement.querySelector<HTMLElement>('[data-slot="mobile-keyboard-frame"]')
    const composerBase = canvasElement.querySelector<HTMLElement>('[data-slot="community-composer-base"]')
    const keyboard = canvasElement.querySelector<HTMLElement>('[data-slot="mobile-soft-keyboard"]')
    const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]')
    const panel = document.querySelector<HTMLElement>(`[data-testid="${tid.memesPopover}"]`)
    const scrollViewport = panel?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')

    await expect(frame).not.toBeNull()
    await expect(composerBase).not.toBeNull()
    await expect(keyboard).not.toBeNull()
    await expect(popover).not.toBeNull()
    await expect(scrollViewport).not.toBeNull()

    const frameRect = frame!.getBoundingClientRect()
    const composerRect = composerBase!.getBoundingClientRect()
    const keyboardRect = keyboard!.getBoundingClientRect()
    const popoverRect = popover!.getBoundingClientRect()
    const searchRect = searchInput!.getBoundingClientRect()
    const viewportRect = scrollViewport!.getBoundingClientRect()

    await expect(searchRect.top).toBeGreaterThanOrEqual(frameRect.top + 59)
    await expect(popoverRect.top).toBeGreaterThanOrEqual(frameRect.top + 59)
    await expect(popoverRect.bottom).toBeLessThanOrEqual(composerRect.top + 0.5)
    await expect(popoverRect.bottom).toBeLessThanOrEqual(keyboardRect.top + 0.5)
    await expect(popoverRect.left).toBeGreaterThanOrEqual(frameRect.left - 0.5)
    await expect(popoverRect.right).toBeLessThanOrEqual(frameRect.right + 0.5)
    await expect(viewportRect.height).toBeGreaterThanOrEqual(72)

    const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
    await expect(overflowPx).toBe(0)

    const computedFontSize = Number.parseFloat(getComputedStyle(searchInput!).fontSize)
    if (window.innerWidth < 640) {
      await expect(computedFontSize).toBeGreaterThanOrEqual(16)
    } else {
      await expect(searchInput!.className).toContain("text-base")
    }
  })
}

export const MobileNarrow375: Story = {
  render: () => <StickerMessagesShowcase narrow />,
}

export const MobileKeyboardOpenLight: Story = {
  parameters: {
    layout: "fullscreen",
    msw: { handlers: mobileKeyboardMemeMswHandlers },
  },
  render: () => <MobileKeyboardOpenShowcase />,
  play: async ({ canvasElement }) => {
    await assertMobileKeyboardMemesGeometry(canvasElement)
  },
}

function MobileViewportMemesShowcase() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [sentMessages, setSentMessages] = useState<RenderMsg[]>([
    {
      id: "vp-msg-1",
      type: "chat",
      authorName: "Cecilia",
      content: "Backend contract locked — ready to ship!",
      grouped: false,
    },
    {
      id: "vp-msg-2",
      type: "chat",
      authorName: "Alli",
      content: "",
      grouped: false,
      attachments: [
        {
          id: "att-sb-cooking",
          kind: "image",
          name: "cooking.gif",
          url: STORY_MEMES[0]!.url,
          thumbnailUrl: STORY_MEMES[0]!.thumbnailUrl ?? undefined,
          contentType: "image/gif",
          width: 320,
          height: 320,
          displayMode: "sticker",
        },
      ],
    },
  ])

  const handleSelectMeme = (meme: CommunityMemeResource) => {
    setSentMessages((current) => [
      ...current,
      {
        id: `vp-msg-${current.length + 1}`,
        type: "chat",
        authorName: "Gus",
        content: "",
        grouped: false,
        attachments: [
          {
            id: meme.attachmentId,
            kind: "image",
            name: `${meme.tag || "sticker"}.gif`,
            url: meme.url,
            thumbnailUrl: meme.thumbnailUrl ?? undefined,
            contentType: meme.contentType,
            width: meme.width ?? 320,
            height: meme.height ?? 320,
            displayMode: "sticker",
          },
        ],
      },
    ])
  }

  return (
    <div
      data-slot="mobile-viewport-memes-shell"
      className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground"
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border/60 px-4">
        <div className="flex items-center gap-1.5 text-sm font-semibold">
          <span className="text-muted-foreground">#</span>
          <span>gus-issues</span>
        </div>
        <span className="text-xs text-muted-foreground">Memes live viewport</span>
      </header>

      <ConversationFooterSlotProvider reserveAccessorySlot>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <div className="flex flex-col gap-1">
            {sentMessages.map((msg) => (
              <Message key={msg.id} m={msg} onCopy={noop} />
            ))}
          </div>
        </div>

        <ConversationFooterShell className="relative z-1 bg-background">
          <ComposerView
            isForumThreadBody={false}
            dragging={false}
            onDragEnter={noop}
            onDragLeave={noop}
            onDragOver={noop}
            onDrop={noop}
            mentionPopup={EMPTY_MENTION_STATE}
            mentionPresentation={{ status: "ready" }}
            channelRefPopup={EMPTY_CHANNEL_REF_STATE}
            pendingFiles={[]}
            removePendingFile={noop}
            fileInputRef={fileInputRef}
            onFileSelect={noop}
            editor={null}
            editorContent={
              <div className="min-h-6 text-base chat-input-line-height">
                <span className="text-muted-foreground">Message #gus-issues</span>
              </div>
            }
            hideAttach={false}
            showSend={true}
            sendDisabled={true}
            memesTriggerVisible={true}
            onSend={noop}
            onUploadFile={noop}
            onSelectMeme={handleSelectMeme}
          />
        </ConversationFooterShell>
      </ConversationFooterSlotProvider>
    </div>
  )
}

export const MobileKeyboardOpenDark: Story = {
  globals: { theme: "dark" },
  parameters: {
    layout: "fullscreen",
    msw: { handlers: mobileKeyboardMemeMswHandlers },
  },
  render: () => <MobileKeyboardOpenShowcase />,
  play: async ({ canvasElement }) => {
    await assertMobileKeyboardMemesGeometry(canvasElement)
  },
}

export const MobileViewportMemes: Story = {
  parameters: {
    layout: "fullscreen",
    msw: { handlers: mobileKeyboardMemeMswHandlers },
  },
  render: () => <MobileViewportMemesShowcase />,
}
