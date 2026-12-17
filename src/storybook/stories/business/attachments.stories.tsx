import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { fn } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { AttachmentCard } from "@/components/community/messages/media/attachment-card"
import { AttachmentPreviewSheet } from "@/components/community/messages/media/attachment-preview-sheet"
import { HtmlAttachmentPreview } from "@/components/community/messages/media/html-attachment-preview"
import { MessageBlockActionsContext } from "@/components/community/messages/markdown/message-block-action-bar"
import { ImageLightbox } from "@/components/community/messages/media/image-lightbox"
import { Message } from "@/components/community/messages/message"
import { MessageImageAttachment } from "@/components/community/messages/media/message-image-attachment"
import { MessageImageStack } from "@/components/community/messages/media/message-image-stack"
import { CodePreview } from "@/components/community/messages/media/code-preview"
import { FileDownloadButton } from "@/components/runtime/file-download-button"
import { Spoiler, MentionPill, ChannelPill, ServerPill } from "@/components/community/messages/markdown/inline-marks"
import { RedactedText } from "@/components/community/messages/markdown/redacted-text"
import type { Attachment, FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"

const pdf: FileAttachment = { id: "storybook-pdf", kind: "file", name: "example.pdf", url: "/preview/example.pdf", size: "1 KB", contentType: "application/pdf" }
const html = { id: "storybook-html", kind: "file" as const, name: "attachment.html", url: "/preview/attachment.html", size: "1 KB", contentType: "text/html" }
function PdfExample() {
  const [open, setOpen] = useState(false)
  return <>
    <Message
      m={{ id: "storybook-agenda", type: "chat", authorName: "Alli", content: "Here is the agenda for tomorrow.", grouped: false, attachments: [pdf] }}
      onCopy={fn()}
      onPreviewAttachment={() => setOpen(true)}
    />
    <AttachmentPreviewSheet open={open} attachment={open ? pdf : null} onOpenChange={setOpen} />
  </>
}
function ImageExample() {
  const [open, setOpen] = useState(false)
  const image = { kind: "image" as const, name: "Profile artwork", url: "/landing/people/lin.webp", width: 320, height: 320 }
  return <>
    <MessageImageAttachment attachment={image} onOpen={() => setOpen(true)} testId="storybook-image-attachment" />
    <ImageLightbox image={open ? { originalUrl: image.url, name: image.name } : null} onClose={() => setOpen(false)} />
  </>
}
type StoryImage = Extract<Attachment, { kind: "image" }>
const stackImages: readonly StoryImage[] = [
  { kind: "image", name: "Continuity poster", url: "/landing/posters/continuity.webp", width: 1200, height: 900 },
  { kind: "image", name: "Identity poster", url: "/landing/posters/identity.webp", width: 1200, height: 900 },
  { kind: "image", name: "Machine poster", url: "/landing/posters/machine.webp", width: 1200, height: 900 },
  { kind: "image", name: "Mobile poster", url: "/landing/posters/mobile.webp", width: 1200, height: 900 },
  { kind: "image", name: "Profile poster", url: "/landing/posters/profile.webp", width: 1200, height: 900 },
  { kind: "image", name: "Server poster", url: "/landing/posters/server.webp", width: 1200, height: 900 },
]
const mixedRatioStackImages: readonly StoryImage[] = [
  { kind: "image", name: "Tall portrait", url: "/landing/people/nina.webp", width: 300, height: 900 },
  { kind: "image", name: "Wide landscape", url: "/landing/values/attention.webp", width: 1600, height: 600 },
  { kind: "image", name: "Square portrait", url: "/landing/people/alex.webp", width: 480, height: 480 },
  { kind: "image", name: "Wide flow", url: "/landing/values/flows.webp", width: 1280, height: 720 },
]
function ImageStackExample({
  id,
  images,
  interactionMode = "auto",
}: {
  id: string
  images: readonly StoryImage[]
  interactionMode?: "auto" | "touch"
}) {
  const [preview, setPreview] = useState<ImagePreview | null>(null)
  const message: RenderMsg = {
    id,
    type: "chat",
    authorName: "Alli",
    content: "",
    grouped: false,
    attachments: [...images],
  }
  const items = images.map((attachment, index) => ({ attachment, index }))
  return <div className={interactionMode === "touch" ? "flex max-w-xs flex-col gap-2" : "max-w-xl"}>
    {interactionMode === "touch" && (
      <div className="text-xs text-muted-foreground">
        Drag the top card left or right to flip through the stack, release early to spring back, or tap to open Lightbox.
      </div>
    )}
    <MessageImageStack
      message={message}
      items={items}
      interactionMode={interactionMode}
      onPreviewImage={setPreview}
    />
    <ImageLightbox image={preview} onClose={() => setPreview(null)} />
  </div>
}
const meta = { title: "Web/Business/Attachments and rich content", tags: ["ai-generated"], decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>], parameters: { docs: { description: { component: "Actual attachment renderers with local PDF/HTML/code/audio files. Media playback, clipboard and OS download outcomes require their own actual checks." } } } } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const Pdf: Story = { render: () => <PdfExample /> }
export const Html: Story = { render: () => <MessageBlockActionsContext value={true}><div data-message-block-actions="enabled" className="contents"><HtmlAttachmentPreview attachment={html} /></div></MessageBlockActionsContext> }
export const Code: Story = { render: () => <CodePreview language="typescript" content={'export const channel = { name: "general", kind: "text" }'} /> }
export const Audio: Story = { render: () => <AttachmentCard attachment={{ id: "storybook-audio", kind: "file", name: "tone.wav", url: "/preview/tone.wav", size: "16 KB", contentType: "audio/wav" }} /> }
export const UnavailableVideo: Story = { render: () => <AttachmentCard attachment={{ id: "storybook-video", kind: "file", name: "unavailable.mp4", url: "/preview/unavailable.mp4", size: "0 KB", contentType: "video/mp4" }} /> }
export const Image: Story = { render: () => <ImageExample /> }
export const ImageStackThree: Story = { render: () => <ImageStackExample id="storybook-image-stack-3" images={stackImages.slice(0, 3)} /> }
export const ImageStackFour: Story = { render: () => <ImageStackExample id="storybook-image-stack-4" images={stackImages.slice(0, 4)} /> }
export const ImageStackOverflow: Story = { render: () => <ImageStackExample id="storybook-image-stack-6" images={stackImages} /> }
export const ImageStackMixedRatios: Story = { render: () => <ImageStackExample id="storybook-image-stack-mixed" images={mixedRatioStackImages} /> }
export const ImageStackTouchSwipe: Story = { render: () => <ImageStackExample id="storybook-image-stack-touch" images={stackImages} interactionMode="touch" /> }
export const Download: Story = { render: () => <FileDownloadButton url="/preview/example.txt" filename="example.ts">Download local example</FileDownloadButton> }
export const InlineContent: Story = { render: () => <div className="flex flex-wrap items-center gap-3"><Spoiler>Hidden until opened</Spoiler><MentionPill onClick={fn()}>Alli</MentionPill><ChannelPill onClick={fn()}>general</ChannelPill><ServerPill onClick={fn()}>Studio</ServerPill><RedactedText text="Contact: [REDACTED]" /></div> }
