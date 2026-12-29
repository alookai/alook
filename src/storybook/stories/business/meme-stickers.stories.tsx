import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, waitFor } from "storybook/test"
import { http, HttpResponse } from "msw"
import { useLayoutEffect, useRef, useState } from "react"
import { BUILTIN_MEMES, type CommunityMemeResource } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"
import { Button } from "@/components/ui/button"
import { ComposerView, type ComposerViewProps } from "@/components/community/messages/composer/composer-view"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "@/components/community/messages/composer/conversation-footer-shell"
import { MemesPopoverContent, type SelectedMeme } from "@/components/community/messages/composer/memes-popover-content"
import { ImageLightbox } from "@/components/community/messages/media/image-lightbox"
import { Message } from "@/components/community/messages/message"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import type { ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"

function stickerSvgMarkup(accent: string, badge: string, eyeOffset = 0): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320"><g>` +
    `<circle cx="160" cy="172" r="112" fill="#FFFDF8" stroke="#E2D7C3" stroke-width="6"/>` +
    `<circle cx="160" cy="172" r="96" fill="${accent}" stroke="#1F1A15" stroke-width="8"/>` +
    `<ellipse cx="142" cy="156" rx="18" ry="22" fill="#FFFDF8" stroke="#1F1A15" stroke-width="5"/>` +
    `<ellipse cx="188" cy="156" rx="18" ry="22" fill="#FFFDF8" stroke="#1F1A15" stroke-width="5"/>` +
    `<circle cx="${147 + eyeOffset}" cy="158" r="8" fill="#1F1A15"/><circle cx="${193 + eyeOffset}" cy="158" r="8" fill="#1F1A15"/>` +
    `<path d="M138 198 Q165 220 192 198" fill="none" stroke="#1F1A15" stroke-width="7" stroke-linecap="round"/>` +
    `<rect x="92" y="34" width="136" height="44" rx="22" fill="#FFFDF8" stroke="#1F1A15" stroke-width="6"/>` +
    `<text x="160" y="64" text-anchor="middle" font-family="ui-sans-serif,system-ui,sans-serif" font-size="22" font-weight="800" fill="#1F1A15">${badge}</text>` +
    `</g></svg>`
  )
}

function stickerSvg(accent: string, badge: string, eyeOffset = 0): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(stickerSvgMarkup(accent, badge, eyeOffset))}`
}

const BUILTIN_STORY_PREVIEWS: Record<string, { accent: string; badge: string; eyeOffset: number }> = {
  "alook-cooking": { accent: "#FF9915", badge: "COOKING", eyeOffset: 2 },
  "alook-lgtm": { accent: "#6F9A72", badge: "LGTM", eyeOffset: 1 },
  "alook-sip-tea": { accent: "#3D67A8", badge: "SIP TEA", eyeOffset: -1 },
  "alook-thinking": { accent: "#E6A23C", badge: "THINK", eyeOffset: 3 },
  "alook-ship-it": { accent: "#C44D3B", badge: "SHIP IT", eyeOffset: 2 },
  "alook-party": { accent: "#9A6BB7", badge: "PARTY", eyeOffset: 0 },
}

function makeMeme(
  slug: string,
  accent: string,
  badge: string,
  animated: boolean,
  eyeOffset: number,
  index: number,
): CommunityMemeResource {
  return {
    id: `sb-meme-${slug}`,
    attachmentId: `att-sb-${slug}`,
    sourceHash: `hash-${slug}`,
    contentType: animated ? "image/gif" : "image/webp",
    size: animated ? 142_000 : 38_000,
    width: 320,
    height: 320,
    url: stickerSvg(accent, badge, eyeOffset),
    thumbnailUrl: animated ? stickerSvg(accent, badge, 0) : null,
    displayMode: "sticker",
    lastUsedAt: 1765797000000 - index * 100_000,
    createdAt: 1765792800000 + index * 60_000,
  }
}

const STORY_MEMES: CommunityMemeResource[] = [
  makeMeme("cooking", "#FF9915", "COOKING", true, 2, 0),
  makeMeme("lgtm", "#6F9A72", "LGTM", true, 1, 1),
  makeMeme("tea", "#3D67A8", "SIP TEA", true, -1, 2),
  makeMeme("think", "#E6A23C", "IDEA!", false, 3, 3),
  makeMeme("ship", "#C44D3B", "SHIP IT", true, 2, 4),
  makeMeme("yay", "#9A6BB7", "YAY!", false, 0, 5),
]

const MOBILE_KEYBOARD_MEMES: CommunityMemeResource[] = [
  ...STORY_MEMES,
  makeMeme("coffee", "#D67D3E", "COFFEE", true, 1, 6),
  makeMeme("nice", "#4D8B6F", "NICE!", true, -1, 7),
  makeMeme("deploy", "#4A6FA5", "DEPLOY", true, 2, 8),
  makeMeme("wait", "#C9963B", "HMM...", false, 0, 9),
  makeMeme("rocket", "#B84739", "LAUNCH", true, 1, 10),
  makeMeme("cheers", "#845EA3", "CHEERS", false, -1, 11),
]

const memeToMsg = (id: string, authorName: string, meme: SelectedMeme): RenderMsg => {
  const isPersonal = "attachmentId" in meme
  const key = isPersonal ? meme.id : meme.slug
  return {
    id,
    type: "chat",
    authorName,
    content: "",
    grouped: false,
    attachments: [{
      id: isPersonal ? meme.attachmentId : `att-${meme.slug}`,
      kind: "image",
      name: `${key}.gif`,
      url: meme.url,
      thumbnailUrl: isPersonal ? (meme.thumbnailUrl ?? undefined) : undefined,
      contentType: meme.contentType,
      width: meme.width ?? 320,
      height: meme.height ?? 320,
      displayMode: "sticker",
    }],
  }
}

const INITIAL_MESSAGES: RenderMsg[] = [
  { id: "sb-msg-1", type: "chat", authorName: "Cecilia", content: "Backend contract locked — ready to ship!", grouped: false },
  memeToMsg("sb-msg-2", "Alli", BUILTIN_MEMES[0]),
]

function createMemeMswHandlers(memes: CommunityMemeResource[], onListMemes?: () => void) {
  return [
    http.get("*/api/community/memes/builtin/:slug", ({ params }) => {
      const match = BUILTIN_STORY_PREVIEWS[String(params.slug ?? "")] ?? BUILTIN_STORY_PREVIEWS["alook-cooking"]!
      return new HttpResponse(stickerSvgMarkup(match.accent, match.badge, match.eyeOffset), {
        headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=31536000, immutable" },
      })
    }),
    http.get("*/api/community/memes", () => {
      onListMemes?.()
      return communityJson({ memes })
    }),
    http.post("*/api/community/memes", async ({ request }) => {
      const isJson = (request.headers.get("content-type") ?? "").includes("application/json")
      const body = isJson ? ((await request.json().catch(() => ({}))) as { sourceAttachmentId?: string }) : {}
      const found = memes.find((m) => m.attachmentId === body.sourceAttachmentId) ?? memes[0]!
      return communityJson({
        meme: { ...found, id: `${isJson ? "collected" : "uploaded"}-${Date.now()}`, attachmentId: body.sourceAttachmentId ?? found.attachmentId, createdAt: Date.now() },
        deduped: false,
      }, { status: 201 })
    }),
    http.delete("*/api/community/memes/:id", ({ params }) => communityJson({ deleted: true, id: String(params.id ?? "") })),
    ...previewNetworkHandlers,
  ]
}

const memeMswHandlers = createMemeMswHandlers(STORY_MEMES)
const mobileKeyboardMemeMswHandlers = createMemeMswHandlers(MOBILE_KEYBOARD_MEMES)
const noop = () => {}

function DemoComposerView(props: Partial<ComposerViewProps> & Pick<ComposerViewProps, "onSelectMeme">) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  return (
    <ComposerView
      isForumThreadBody={false} dragging={false}
      onDragEnter={noop} onDragLeave={noop} onDragOver={noop} onDrop={noop}
      mentionPopup={EMPTY_MENTION_STATE} mentionPresentation={{ status: "ready" }}
      channelRefPopup={EMPTY_CHANNEL_REF_STATE} pendingFiles={[]} removePendingFile={noop}
      fileInputRef={fileInputRef} onFileSelect={noop} editor={null}
      hideAttach={false} showSend={true} sendDisabled={true} memesTriggerVisible={true}
      onSend={noop} onUploadFile={noop}
      editorContent={<div className="min-h-6 text-base chat-input-line-height"><span className="text-muted-foreground">Message #gus-issues</span></div>}
      {...props}
    />
  )
}

function ComposerOptionAWorkbench() {
  const [hasDraft, setHasDraft] = useState(false)
  const [sentMessages, setSentMessages] = useState<RenderMsg[]>(INITIAL_MESSAGES)
  const [preview, setPreview] = useState<ImagePreview | null>(null)

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-4">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>Sticker and Send stay side-by-side on the right at rest and while typing.</span>
        <Button type="button" variant="outline" size="sm" onClick={() => setHasDraft((v) => !v)}>
          {hasDraft ? "Clear draft" : "Simulate typing"}
        </Button>
      </div>
      <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-background p-3">
        {sentMessages.map((msg) => <Message key={msg.id} m={msg} onCopy={noop} onPreviewImage={setPreview} />)}
      </div>
      <DemoComposerView
        sendDisabled={!hasDraft}
        memesTriggerVisible={true}
        onSend={() => setHasDraft(false)}
        onSelectMeme={(meme) => setSentMessages((cur) => [...cur, memeToMsg(`sb-msg-${cur.length + 1}`, "Gus", meme)])}
        editorContent={
          <div className="min-h-6 text-base chat-input-line-height">
            {hasDraft ? <span className="text-foreground">Shipping this PR right now</span> : <span className="text-muted-foreground">Message /gus-issues</span>}
          </div>
        }
      />
      <ImageLightbox image={preview} onClose={() => setPreview(null)} />
    </div>
  )
}

function MemesPopoverSurfaceShowcase() {
  const [lastPicked, setLastPicked] = useState<string | null>(null)
  return (
    <div className="mx-auto flex max-w-md flex-col items-end gap-3 p-6">
      <div data-slot="popover-content" className="w-auto overflow-hidden rounded-[20px] border border-border shadow-(--e2)">
        <MemesPopoverContent onSelectMeme={(meme) => setLastPicked("id" in meme ? meme.id : meme.slug)} onClose={noop} />
      </div>
      {lastPicked && <p className="text-xs text-muted-foreground">Sent sticker: #{lastPicked}</p>}
    </div>
  )
}

function StickerMessagesShowcase({ narrow = false }: { narrow?: boolean }) {
  const [preview, setPreview] = useState<ImagePreview | null>(null)
  const photoMsg: RenderMsg = {
    id: "sb-photo-row", type: "chat", authorName: "Cecilia",
    content: "Regular photo attachment stays framed for contrast:", grouped: false,
    attachments: [{ id: "att-sb-photo", kind: "image", name: "continuity.webp", url: "/landing/posters/continuity.webp", contentType: "image/webp", width: 1200, height: 900 }],
  }
  return (
    <div className={narrow ? "mx-auto w-93.75 max-w-full p-3" : "mx-auto max-w-xl p-4"}>
      <div className="flex flex-col gap-2 rounded-xl border border-border/60 bg-background p-3">
        <Message m={memeToMsg("sb-sticker-row", "Alli", STORY_MEMES[1]!)} onCopy={noop} onPreviewImage={setPreview} />
        <Message m={photoMsg} onCopy={noop} onPreviewImage={setPreview} />
      </div>
      <ImageLightbox image={preview} onClose={() => setPreview(null)} />
    </div>
  )
}

const KEYBOARD_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"] as const

function MobileKeyboardOpenShowcase() {
  const [sentCount, setSentCount] = useState(0)

  useLayoutEffect(() => {
    const root = document.documentElement
    const prevTop = root.style.getPropertyValue("--app-safe-area-top")
    const prevKb = root.style.getPropertyValue("--alook-keyboard-bottom")
    root.style.setProperty("--app-safe-area-top", "59px")
    root.style.setProperty("--alook-keyboard-bottom", "316px")
    window.dispatchEvent(new Event("alook:keyboard-change"))
    return () => {
      if (prevTop) root.style.setProperty("--app-safe-area-top", prevTop); else root.style.removeProperty("--app-safe-area-top")
      if (prevKb) root.style.setProperty("--alook-keyboard-bottom", prevKb); else root.style.removeProperty("--alook-keyboard-bottom")
      window.dispatchEvent(new Event("alook:keyboard-change"))
    }
  }, [])

  return (
    <div data-slot="mobile-keyboard-frame" className="relative mx-auto flex h-[min(844px,100dvh)] w-97.5 max-w-full flex-col overflow-hidden bg-background text-foreground shadow-sm">
      <div aria-hidden="true" data-slot="mobile-status-bar" className="flex h-14.75 shrink-0 items-center justify-between px-6 pt-2 text-xs font-semibold">
        <span>9:41</span>
        <span className="h-7 w-28 rounded-full bg-black ring-1 ring-transparent dark:ring-white/15" />
        <span className="text-muted-foreground">5G</span>
      </div>
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border/60 px-4">
        <div className="flex items-center gap-1.5 text-sm font-semibold"><span className="text-muted-foreground">#</span><span>gus-issues</span></div>
        <span className="text-xs text-muted-foreground">{sentCount > 0 ? `Sent ${sentCount}` : "Mobile keyboard QA"}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-3 py-2">
        <div className="flex flex-col gap-1">{INITIAL_MESSAGES.map((msg) => <Message key={msg.id} m={msg} onCopy={noop} />)}</div>
      </div>
      <div data-slot="mobile-keyboard-composer" className="shrink-0 bg-background">
        <DemoComposerView outerClassName="relative px-3 pb-2 pt-1" onSelectMeme={() => setSentCount((c) => c + 1)} />
      </div>
      <div aria-hidden="true" data-slot="mobile-soft-keyboard" className="flex h-79 shrink-0 flex-col justify-between border-t border-border/70 bg-muted/95 px-1.5 pt-2 pb-2 select-none">
        <div className="flex items-center justify-around border-b border-border/50 pb-1.5 text-xs text-muted-foreground">
          <span>“cooking”</span><span>lgtm</span><span>ship</span>
        </div>
        {KEYBOARD_ROWS.map((row) => (
          <div key={row} className="flex justify-center gap-1">
            {row.split("").map((key) => (
              <span key={key} className="flex h-10.5 min-w-8 flex-1 items-center justify-center rounded-md bg-background text-base text-foreground shadow-xs">{key}</span>
            ))}
          </div>
        ))}
        <div className="flex items-center gap-1.5">
          <span className="flex h-10.5 w-14 items-center justify-center rounded-md bg-border/60 text-xs font-medium">123</span>
          <span className="flex h-10.5 flex-1 items-center justify-center rounded-md bg-background text-sm text-muted-foreground shadow-xs">space</span>
          <span className="flex h-10.5 w-22 items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground shadow-xs">Search</span>
        </div>
        <div className="flex justify-center"><span className="h-1.25 w-33 rounded-full bg-foreground/75" /></div>
      </div>
    </div>
  )
}

function MobileViewportMemesShowcase() {
  const [sentMessages, setSentMessages] = useState<RenderMsg[]>(INITIAL_MESSAGES)
  return (
    <div data-slot="mobile-viewport-memes-shell" className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border/60 px-4">
        <div className="flex items-center gap-1.5 text-sm font-semibold"><span className="text-muted-foreground">#</span><span>gus-issues</span></div>
        <span className="text-xs text-muted-foreground">Memes live viewport</span>
      </header>
      <ConversationFooterSlotProvider reserveAccessorySlot>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <div className="flex flex-col gap-1">{sentMessages.map((msg) => <Message key={msg.id} m={msg} onCopy={noop} />)}</div>
        </div>
        <ConversationFooterShell className="relative z-1 bg-background">
          <DemoComposerView onSelectMeme={(meme) => setSentMessages((cur) => [...cur, memeToMsg(`vp-msg-${cur.length + 1}`, "Gus", meme)])} />
        </ConversationFooterShell>
      </ConversationFooterSlotProvider>
    </div>
  )
}

async function assertMobileKeyboardMemesGeometry(canvasElement: HTMLElement) {
  const trigger = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.composerMemesTrigger}"]`)
  await expect(trigger).not.toBeNull()
  await userEvent.click(trigger!)
  await waitFor(async () => {
    await expect(document.querySelector<HTMLElement>(`[data-testid="${tid.memesGrid}"]`)).not.toBeNull()
  })
  const uploadButton = document.querySelector<HTMLButtonElement>(`[data-testid="${tid.memesUploadButton}"]`)
  await expect(uploadButton).not.toBeNull()

  await waitFor(async () => {
    const frame = canvasElement.querySelector<HTMLElement>('[data-slot="mobile-keyboard-frame"]')
    const composerBase = canvasElement.querySelector<HTMLElement>('[data-slot="community-composer-base"]')
    const keyboard = canvasElement.querySelector<HTMLElement>('[data-slot="mobile-soft-keyboard"]')
    const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]')
    const scrollViewport = document.querySelector<HTMLElement>(`[data-testid="${tid.memesPopover}"] [data-slot="scroll-area-viewport"]`)
    await expect(frame && composerBase && keyboard && popover && scrollViewport).toBeTruthy()

    const [frameRect, composerRect, keyboardRect, popoverRect, uploadRect, viewportRect] =
      [frame!, composerBase!, keyboard!, popover!, uploadButton!, scrollViewport!].map((el) => el.getBoundingClientRect())

    await expect(uploadRect!.top).toBeGreaterThanOrEqual(frameRect!.top + 59)
    await expect(popoverRect!.top).toBeGreaterThanOrEqual(frameRect!.top + 59)
    await expect(popoverRect!.bottom).toBeLessThanOrEqual(composerRect!.top + 0.5)
    await expect(popoverRect!.bottom).toBeLessThanOrEqual(keyboardRect!.top + 0.5)
    await expect(popoverRect!.left).toBeGreaterThanOrEqual(frameRect!.left - 0.5)
    await expect(popoverRect!.right).toBeLessThanOrEqual(frameRect!.right + 0.5)
    await expect(viewportRect!.height).toBeGreaterThanOrEqual(72)
    await expect(Math.max(0, document.documentElement.scrollWidth - window.innerWidth)).toBe(0)
  })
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
          "Minimal Alook Meme/GIF Stickers: Option A empty-composer Sticker trigger, pure Memes popover, frameless <= 160px sticker message rendering, and 1-click Save flows.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

let composerOptionAMemeListFetches = 0
const composerOptionAMswHandlers = createMemeMswHandlers(STORY_MEMES, () => {
  composerOptionAMemeListFetches += 1
})

export const ComposerOptionALight: Story = {
  parameters: { msw: { handlers: composerOptionAMswHandlers } },
  render: () => <ComposerOptionAWorkbench />,
  play: async ({ canvasElement }) => {
    composerOptionAMemeListFetches = 0
    const trigger = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.composerMemesTrigger}"]`)
    await expect(trigger).not.toBeNull()
    // Built-in sticker already in chat must not expose a Save button
    await expect(canvasElement.querySelector(`[data-testid="${tid.attachmentSaveMeme}"]`)).toBeNull()

    // First open loads memes once and applies GPU-only open/close motion
    await userEvent.click(trigger!)
    let popup: HTMLElement | null = null
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.memeTile("sb-meme-cooking")}"]`)).not.toBeNull()
      popup = document.querySelector<HTMLElement>('[data-slot="popover-content"][data-alook-memes-popover]')
      await expect(popup).not.toBeNull()
      await expect(popup!.hasAttribute("data-starting-style")).toBe(false)
    })
    const popupStyle = getComputedStyle(popup!)
    await expect(popupStyle.transitionProperty).toContain("opacity")
    await expect(popupStyle.transitionProperty).toContain("transform")
    await expect(popupStyle.animationName).toBe("none")
    const fetchesAfterFirstOpen = composerOptionAMemeListFetches
    await expect(fetchesAfterFirstOpen).toBe(1)

    // Close and reopen: 0 redundant fetches, instant cached grid
    await userEvent.click(trigger!)
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.memesGrid}"]`)).toBeNull()
    })
    await userEvent.click(trigger!)
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.memeTile("sb-meme-cooking")}"]`)).not.toBeNull()
    })
    await expect(composerOptionAMemeListFetches).toBe(fetchesAfterFirstOpen)

    // Clicking a built-in meme closes popover and appends sticker immediately
    const builtinTile = document.querySelector<HTMLButtonElement>(`[data-testid="${tid.memeTile("alook-lgtm")}"]`)
    await expect(builtinTile).not.toBeNull()
    await userEvent.click(builtinTile!)
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.memesGrid}"]`)).toBeNull()
    })
    const lgtmUrl = BUILTIN_MEMES.find((m) => m.slug === "alook-lgtm")!.url
    await waitFor(async () => {
      await expect(canvasElement.querySelectorAll(`img[src="${lgtmUrl}"]`).length).toBe(1)
    })
  },
}
export const ComposerOptionADark: Story = { globals: { theme: "dark" }, render: () => <ComposerOptionAWorkbench /> }
export const MemesPopoverLight: Story = { render: () => <MemesPopoverSurfaceShowcase /> }
export const MemesPopoverDark: Story = { globals: { theme: "dark" }, render: () => <MemesPopoverSurfaceShowcase /> }
export const StickerMessagesLight: Story = { render: () => <StickerMessagesShowcase /> }
export const StickerMessagesDark: Story = { globals: { theme: "dark" }, render: () => <StickerMessagesShowcase /> }
export const MobileNarrow375: Story = { render: () => <StickerMessagesShowcase narrow /> }
export const MobileKeyboardOpenLight: Story = {
  parameters: { layout: "fullscreen", msw: { handlers: mobileKeyboardMemeMswHandlers } },
  render: () => <MobileKeyboardOpenShowcase />,
  play: async ({ canvasElement }) => { await assertMobileKeyboardMemesGeometry(canvasElement) },
}
export const MobileKeyboardOpenDark: Story = {
  globals: { theme: "dark" },
  parameters: { layout: "fullscreen", msw: { handlers: mobileKeyboardMemeMswHandlers } },
  render: () => <MobileKeyboardOpenShowcase />,
  play: async ({ canvasElement }) => { await assertMobileKeyboardMemesGeometry(canvasElement) },
}
export const MobileViewportMemes: Story = {
  parameters: { layout: "fullscreen", msw: { handlers: mobileKeyboardMemeMswHandlers } },
  render: () => <MobileViewportMemesShowcase />,
}
