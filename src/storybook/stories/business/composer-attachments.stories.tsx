import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useRef, useState } from "react"
import { fn } from "storybook/test"
import { ComposerView } from "@/components/community/messages/composer/composer-view"
import { Button } from "@/components/ui/button"
import type { PendingFile } from "@/hooks/use-file-attachments"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import { BusinessFixtures } from "../../preview/business-fixtures"

function createSamplePendingFiles(variant: "mixed" | "ratios"): PendingFile[] {
  const landscape: PendingFile = {
    draftId: "story-landscape",
    file: new File(["landscape"], "continuity-poster.webp", { type: "image/webp" }),
    thumbnailUrl: "/landing/posters/continuity.webp",
    thumbnailBlob: null,
    width: 1200,
    height: 900,
  }
  const portrait: PendingFile = {
    draftId: "story-portrait",
    file: new File(["portrait"], "portrait-avatar.webp", { type: "image/webp" }),
    thumbnailUrl: "/landing/people/nina.webp",
    thumbnailBlob: null,
    width: 300,
    height: 900,
  }
  const square: PendingFile = {
    draftId: "story-square",
    file: new File(["square"], "alook-icon.png", { type: "image/png" }),
    thumbnailUrl: "/icon-512.png",
    thumbnailBlob: null,
    width: 512,
    height: 512,
  }

  if (variant === "ratios") {
    return [landscape, portrait, square]
  }

  const documentFile: PendingFile = {
    draftId: "story-doc",
    file: new File(["notes"], "release-notes.pdf", { type: "application/pdf" }),
    thumbnailUrl: null,
    thumbnailBlob: null,
  }
  const preparingImage: PendingFile = {
    draftId: "story-preparing",
    file: new File(["uploading"], "uploading-shot.png", { type: "image/png" }),
    thumbnailUrl: null,
    thumbnailBlob: null,
    preparing: true,
  }
  const failedImage: PendingFile = {
    draftId: "story-failed",
    file: new File(["broken"], "corrupted-image.png", { type: "image/png" }),
    thumbnailUrl: null,
    thumbnailBlob: null,
    preparationFailed: true,
  }

  return [landscape, portrait, square, documentFile, preparingImage, failedImage]
}

function ComposerAttachmentsWorkbench({
  variant = "mixed",
  onSend = fn(),
  onUploadFile = fn(),
}: {
  variant?: "mixed" | "ratios"
  onSend?: () => void
  onUploadFile?: () => void
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>(() => createSamplePendingFiles(variant))

  return (
    <BusinessFixtures>
      <div className="mx-auto flex min-h-88 max-w-2xl flex-col justify-between gap-4 p-4">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Hover any image chip to inspect the 192×192 object-contain preview popover above the composer.</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPendingFiles(createSamplePendingFiles(variant))}
          >
            Reset chips
          </Button>
        </div>

        <ComposerView
          isForumThreadBody={false}
          dragging={false}
          onDragEnter={fn()}
          onDragLeave={fn()}
          onDragOver={fn()}
          onDrop={fn()}
          mentionPopup={EMPTY_MENTION_STATE}
          mentionPresentation={{ status: "ready" }}
          channelRefPopup={EMPTY_CHANNEL_REF_STATE}
          pendingFiles={pendingFiles}
          removePendingFile={(index) => {
            setPendingFiles((current) => current.filter((_, itemIndex) => itemIndex !== index))
          }}
          fileInputRef={fileInputRef}
          onFileSelect={fn()}
          editor={null}
          editorContent={<div className="min-h-6 text-base text-muted-foreground">Message /general</div>}
          hideAttach={false}
          showSend={true}
          sendDisabled={pendingFiles.length === 0}
          onSend={onSend}
          onUploadFile={onUploadFile}
        />
      </div>
    </BusinessFixtures>
  )
}

const meta = {
  title: "Web/Business/Composer attachments",
  component: ComposerAttachmentsWorkbench,
  tags: ["autodocs", "ai-generated"],
  args: {
    variant: "mixed",
    onSend: fn(),
    onUploadFile: fn(),
  },
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Composer pending attachment chips showing rounded inline thumbnails for ready images, icon fallbacks for preparing/failed/non-image attachments, and desktop hover preview popovers (192×192 object-contain).",
      },
    },
  },
} satisfies Meta<typeof ComposerAttachmentsWorkbench>

export default meta
type Story = StoryObj<typeof meta>

export const PendingImageThumbnails: Story = {
  args: {
    variant: "mixed",
  },
}

export const MixedAspectRatios: Story = {
  args: {
    variant: "ratios",
  },
}

function ComposerReplyAndAttachmentsPlayground() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [replyOpen, setReplyOpen] = useState(false)
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([])
  const [draft, setDraft] = useState("")
  const [multiline, setMultiline] = useState(false)
  const canSend = draft.trim().length > 0 || pendingFiles.length > 0

  return (
    <BusinessFixtures>
      <div className="mx-auto flex min-h-96 max-w-2xl flex-col justify-between gap-4 py-4">
        <div className="flex flex-wrap items-center gap-2 px-3">
          <Button
            variant="outline"
            size="sm"
            data-testid="toggle-reply"
            onClick={() => setReplyOpen((open) => !open)}
          >
            {replyOpen ? "Close reply" : "Open reply"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="toggle-attachments"
            onClick={() => setPendingFiles((files) => (files.length > 0 ? [] : createSamplePendingFiles("ratios").slice(0, 2)))}
          >
            {pendingFiles.length > 0 ? "Clear files" : "Add files"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="toggle-draft"
            onClick={() => setDraft((text) => (text ? "" : "Ready to ship the updated composer layout"))}
          >
            {draft ? "Clear draft" : "Fill draft"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="toggle-multiline"
            onClick={() => {
              setMultiline((multi) => !multi)
              setDraft((text) => text || "First line of draft text")
            }}
          >
            {multiline ? "Single line" : "Multiline"}
          </Button>
        </div>

        <ComposerView
          isForumThreadBody={false}
          dragging={false}
          onDragEnter={fn()}
          onDragLeave={fn()}
          onDragOver={fn()}
          onDrop={fn()}
          mentionPopup={EMPTY_MENTION_STATE}
          mentionPresentation={{ status: "ready" }}
          channelRefPopup={EMPTY_CHANNEL_REF_STATE}
          replyingTo={replyOpen ? {
            authorName: "Gus",
            text: "Walk through the composer spacing, concentric send button corners, and reply preview truncation",
          } : undefined}
          onCancelReply={() => setReplyOpen(false)}
          pendingFiles={pendingFiles}
          removePendingFile={(index) => {
            setPendingFiles((current) => current.filter((_, itemIndex) => itemIndex !== index))
          }}
          fileInputRef={fileInputRef}
          onFileSelect={fn()}
          editor={null}
          editorContent={
            <div className="min-h-6 text-base chat-input-line-height">
              {draft ? (
                multiline ? (
                  <>
                    <p>{draft}</p>
                    <p>Second line verifying button alignment on multiline input</p>
                    <p>Third line keeping the bottom concentric pill curve clean</p>
                  </>
                ) : (
                  <span>{draft}</span>
                )
              ) : (
                <span className="text-muted-foreground">Message /general</span>
              )}
            </div>
          }
          hideAttach={false}
          showSend={true}
          sendDisabled={!canSend}
          memesTriggerVisible={true}
          onSelectMeme={fn()}
          onSend={fn()}
          onUploadFile={fn()}
        />
      </div>
    </BusinessFixtures>
  )
}

export const ReplyAndAttachments: Story = {
  render: () => <ComposerReplyAndAttachmentsPlayground />,
}

function UnifiedCanvasShowcase() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const sampleFiles = createSamplePendingFiles("ratios").slice(0, 2)
  const sampleReply = {
    authorName: "Gus",
    text: "Walk through the composer spacing, concentric send button corners, and reply preview truncation",
  }
  const commonProps = {
    isForumThreadBody: false,
    dragging: false,
    onDragEnter: fn(),
    onDragLeave: fn(),
    onDragOver: fn(),
    onDrop: fn(),
    mentionPopup: EMPTY_MENTION_STATE,
    mentionPresentation: { status: "ready" as const },
    channelRefPopup: EMPTY_CHANNEL_REF_STATE,
    removePendingFile: fn(),
    fileInputRef,
    onFileSelect: fn(),
    editor: null,
    hideAttach: false,
    showSend: true,
    memesTriggerVisible: true,
    onSelectMeme: fn(),
    onSend: fn(),
    onUploadFile: fn(),
  }

  return (
    <BusinessFixtures>
      <div
        data-testid="composer-unified-showcase"
        className="mx-auto flex max-w-2xl flex-col gap-5 py-4"
      >
        <section data-state="plain" className="flex flex-col gap-1.5">
          <div className="px-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            a. Plain / Idle
          </div>
          <ComposerView
            {...commonProps}
            pendingFiles={[]}
            sendDisabled={true}
            editorContent={<div className="min-h-6 text-base chat-input-line-height text-muted-foreground">Message /general</div>}
          />
        </section>

        <section data-state="reply-only" className="flex flex-col gap-1.5">
          <div className="px-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            b. Reply only
          </div>
          <ComposerView
            {...commonProps}
            replyingTo={sampleReply}
            onCancelReply={fn()}
            pendingFiles={[]}
            sendDisabled={true}
            editorContent={<div className="min-h-6 text-base chat-input-line-height text-muted-foreground">Message /general</div>}
          />
        </section>

        <section data-state="attachments-only" className="flex flex-col gap-1.5">
          <div className="px-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            c. Attachments only (ready send)
          </div>
          <ComposerView
            {...commonProps}
            pendingFiles={sampleFiles}
            sendDisabled={false}
            editorContent={<div className="min-h-6 text-base chat-input-line-height text-muted-foreground">Message /general</div>}
          />
        </section>

        <section data-state="reply-and-attachments" className="flex flex-col gap-1.5">
          <div className="px-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            d. Reply + Attachments (ready send)
          </div>
          <ComposerView
            {...commonProps}
            replyingTo={sampleReply}
            onCancelReply={fn()}
            pendingFiles={sampleFiles}
            sendDisabled={false}
            editorContent={<div className="min-h-6 text-base chat-input-line-height">Ready to ship the unified composer canvas</div>}
          />
        </section>

        <section data-state="reply-attachments-multiline" className="flex flex-col gap-1.5">
          <div className="px-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            e. Reply + Attachments (multiline, ready send)
          </div>
          <ComposerView
            {...commonProps}
            replyingTo={sampleReply}
            onCancelReply={fn()}
            pendingFiles={sampleFiles}
            sendDisabled={false}
            editorContent={
              <div className="min-h-6 text-base chat-input-line-height">
                <p>First line inside the unified canvas</p>
                <p>Second line verifying bottom controls stay anchored cleanly</p>
              </div>
            }
          />
        </section>
      </div>
    </BusinessFixtures>
  )
}

export const UnifiedCanvasStates: Story = {
  render: () => <UnifiedCanvasShowcase />,
}
