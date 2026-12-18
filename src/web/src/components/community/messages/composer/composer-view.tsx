"use client"

import {
  useContext,
  useRef,
  useState,
  type ChangeEventHandler,
  type ComponentProps,
  type DragEventHandler,
  type MouseEventHandler,
  type RefObject,
  type ReactNode,
} from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { EditorContent, type Editor } from "@tiptap/react"
import { Camera, FileIcon, ImageIcon, LoaderCircle, PlusCircle, Sticker, X } from "@/components/icons/lucide";
import { isMobile } from "@alook/shared"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { prefetchMemes } from "@/hooks/community/use-memes"
import type { PendingFile } from "@/hooks/use-file-attachments"
import type {
  ChannelRefCandidatePresentation,
  ChannelRefPopupState,
} from "@/lib/community/messages/channel-ref-extension"
import type {
  MentionCandidatePresentation,
  MentionPopupState,
} from "@/lib/community/messages/mention-extension"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import {
  ChannelRefList,
  CommunityMentionList,
} from "./composer-suggestion-popups"
import type { ComposerReplyTarget, MentionCandidateSource } from "./composer-types"
import { ComposerSendButton } from "./composer-send-button"
import type { SelectedMeme } from "./memes-popover-content"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useComposerTrayExit } from "@/hooks/use-surface-continuity-motion"

const COMPOSER_OUTER_CLASS =
  "relative pl-[var(--community-composer-inline-start)] pr-[var(--community-composer-inline-end)] pb-3 pt-0"

const ATTACHMENT_CHIP_CLASS =
  "group relative flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs sm:min-h-9.5 sm:gap-2 sm:px-3 sm:py-2"

function replyBarClassName(hasFiles: boolean, animated: boolean): string {
  return `community-composer-tray ${animated ? "community-composer-tray-enter pointer-events-auto relative z-0 " : ""}flex items-center gap-2 border border-border/40 bg-muted px-4 py-2 text-xs text-muted-foreground ${
    hasFiles
      ? "community-composer-tray-stacked-top rounded-t-(--community-composer-top-radius) border-b-0"
      : `community-composer-tray-bottom-edge ${animated ? "mb-1.5 " : ""}rounded-(--community-composer-top-radius) shadow-(--e1)`
  }`
}

function attachmentsTrayClassName(hasReply: boolean, animated: boolean): string {
  return `community-composer-tray community-composer-tray-bottom-edge ${animated ? "community-composer-tray-enter pointer-events-auto relative z-0 mb-1.5 " : ""}grid grid-cols-2 items-start gap-2 border border-border/40 bg-muted px-3 py-2 shadow-(--e1) sm:flex sm:flex-wrap sm:px-4 ${
    hasReply
      ? "community-composer-tray-stacked-bottom rounded-b-(--community-composer-top-radius)"
      : "rounded-(--community-composer-top-radius)"
  }`
}

function ReplyPreviewContent({ replyingTo }: { replyingTo: ComposerReplyTarget }) {
  return (
    <>
      Replying to{" "}
      <span className="font-medium text-foreground">
        {replyingTo.authorName}
      </span>
      <span aria-hidden="true"> · </span>
      <span className="text-foreground/70">{replyingTo.text}</span>
    </>
  )
}

function ComposerTrayExitOverlay({
  scopeKey,
  replyingTo,
  pendingFiles,
}: {
  scopeKey?: string
  replyingTo?: ComposerReplyTarget
  pendingFiles: PendingFile[]
}) {
  const hasContextTray = Boolean(replyingTo) || pendingFiles.length > 0
  const traySnapshotKey = hasContextTray
    ? `${replyingTo?.authorName ?? ""}\0${replyingTo?.text ?? ""}\0${pendingFiles.map((f, i) => `${f.draftId ?? i}:${f.file.name}:${f.preparing ? 1 : 0}:${f.preparationFailed ? 1 : 0}`).join("\x1f")}`
    : ""
  const { exiting, exitingRef } = useComposerTrayExit({
    scopeKey,
    active: hasContextTray,
    snapshotKey: traySnapshotKey,
    snapshot: hasContextTray ? { replyingTo, pendingFiles } : null,
  })
  if (!exiting) return null
  const hasFiles = exiting.pendingFiles.length > 0
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-full -mx-2 overflow-hidden px-2 pb-1.5"
    >
      <div ref={exitingRef} className="origin-bottom">
        {exiting.replyingTo && (
          <div data-slot="composer-reply-bar-exit" className={replyBarClassName(hasFiles, false)}>
            <div className="min-w-0 flex-1 truncate">
              <ReplyPreviewContent replyingTo={exiting.replyingTo} />
            </div>
            <span className="ml-auto grid size-6 shrink-0 place-items-center rounded-full sm:size-4">
              <X className="size-3.5" />
            </span>
          </div>
        )}
        {hasFiles && (
          <div
            data-slot="composer-pending-attachments-exit"
            className={attachmentsTrayClassName(Boolean(exiting.replyingTo), false)}
          >
            {exiting.pendingFiles.map((pendingFile, index) => (
              <div key={pendingFile.draftId ?? index} className={ATTACHMENT_CHIP_CLASS}>
                {pendingFile.preparing ? (
                  <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" />
                ) : pendingFile.file.type.startsWith("image/") ? (
                  <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate text-foreground sm:max-w-30 sm:flex-none">
                  {pendingFile.file.name}
                </span>
                <span className="grid size-6 shrink-0 place-items-center rounded-full sm:size-4">
                  <X className="size-3" />
                </span>
                {pendingFile.preparationFailed && (
                  <span className="basis-full text-destructive">
                    Could not prepare. Remove this file and try again.
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function MemesPopoverSkeleton() {
  return (
    <SkeletonGroup
      role="status"
      aria-label="Memes"
      aria-busy="true"
      className="flex w-[calc(100vw-1.5rem)] max-w-full flex-col sm:w-80"
    >
      <div aria-hidden="true" className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-2 pb-1.5">
        <Skeleton className="h-4 w-14 rounded" />
        <Skeleton className="size-8 rounded-lg" />
      </div>
      <div aria-hidden="true" className="grid grid-cols-4 gap-1.5 px-2.5 pb-2.5">
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="aspect-square rounded-lg" />
        ))}
      </div>
    </SkeletonGroup>
  )
}

const memesPopoverLazy = createPreloadableLazy(
  () => import("./memes-popover-content").then((mod) => mod.MemesPopoverContent),
  () => <MemesPopoverSkeleton />,
  { label: "memes" },
)

export function shouldShowMobileAttachmentMenu(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "")
  return /Android/i.test(ua)
}

function PendingAttachmentChip({
  pendingFile,
  hoverCapable,
  onRemove,
}: {
  pendingFile: PendingFile
  hoverCapable: boolean
  onRemove: () => void
}) {
  const [failedThumbnailUrl, setFailedThumbnailUrl] = useState<string | null>(null)
  const isImage = pendingFile.file.type.startsWith("image/")
  const thumbnailUrl = isImage && !pendingFile.preparing && !pendingFile.preparationFailed && pendingFile.thumbnailUrl
    ? pendingFile.thumbnailUrl
    : null
  const hasValidThumbnail = thumbnailUrl !== null && failedThumbnailUrl !== thumbnailUrl

  const mediaAndName = (
    <>
      {pendingFile.preparing ? (
        <LoaderCircle
          aria-hidden="true"
          data-slot="composer-pending-spinner"
          className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
        />
      ) : hasValidThumbnail ? (
        <img
          src={thumbnailUrl}
          alt=""
          aria-hidden="true"
          data-slot="composer-pending-thumbnail"
          onError={() => setFailedThumbnailUrl(thumbnailUrl)}
          className="size-5 shrink-0 rounded-xs object-cover"
        />
      ) : isImage ? (
        <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 truncate text-foreground sm:max-w-30 sm:flex-none">
        {pendingFile.file.name}
      </span>
    </>
  )

  return (
    <div
      data-slot="composer-pending-attachment-chip"
      aria-busy={pendingFile.preparing || undefined}
      className={ATTACHMENT_CHIP_CLASS}
    >
      {hasValidThumbnail && hoverCapable ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={150}
            closeDelay={100}
            nativeButton={false}
            render={<span className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-none sm:gap-2" />}
          >
            {mediaAndName}
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="center"
            sideOffset={8}
            initialFocus={false}
            finalFocus={false}
            data-slot="composer-image-preview-popover"
            className="pointer-events-none w-auto overflow-hidden p-1.5"
          >
            <div className="flex size-48 items-center justify-center overflow-hidden rounded-md bg-muted/40">
              <img
                src={thumbnailUrl}
                alt={pendingFile.file.name}
                onError={() => setFailedThumbnailUrl(thumbnailUrl)}
                className="size-full object-contain"
              />
            </div>
          </PopoverContent>
        </Popover>
      ) : (
        mediaAndName
      )}
      {pendingFile.preparing && (
        <span role="status" className="sr-only">
          Preparing…
        </span>
      )}
      <IconButton
        variant="ghost"
        size="icon"
        onClick={onRemove}
        className="grid size-6 shrink-0 place-items-center rounded-full hover:bg-destructive/10 hover:text-destructive max-sm:after:-inset-y-2.5 sm:size-4"
        tooltip="Remove file"
      >
        <X className="size-3" />
      </IconButton>
      {pendingFile.preparationFailed && (
        <span role="alert" className="basis-full text-destructive">
          Could not prepare. Remove this file and try again.
        </span>
      )}
    </div>
  )
}

export type ComposerViewProps = {
  isForumThreadBody: boolean
  dragging: boolean
  onDragEnter: DragEventHandler<HTMLDivElement>
  onDragLeave: DragEventHandler<HTMLDivElement>
  onDragOver: DragEventHandler<HTMLDivElement>
  onDrop: DragEventHandler<HTMLDivElement>
  mentionPopup: MentionPopupState
  mentionPresentation: MentionCandidatePresentation
  mentionPagination?: MentionCandidateSource
  channelRefPopup: ChannelRefPopupState
  channelRefPresentation?: ChannelRefCandidatePresentation
  channelRefRetry?: () => void
  replyingTo?: ComposerReplyTarget
  onCancelReply?: () => void
  pendingFiles: PendingFile[]
  removePendingFile: (index: number) => void
  fileInputRef: RefObject<HTMLInputElement | null>
  onFileSelect: ChangeEventHandler<HTMLInputElement>
  editorContent?: ReactNode
  editor: Editor | null
  placeholder?: string
  showPlaceholder?: boolean
  hideAttach: boolean
  showSend: boolean
  sending?: boolean
  sendDisabled: boolean
  memesTriggerVisible?: boolean
  memesDisabled?: boolean
  inputTestId?: string
  sendTestId?: string
  attachTestId?: string
  fileInputTestId?: string
  outerClassName?: string
  trayScopeKey?: string
  onSend: () => void
  onUploadFile: () => void
  onSelectMeme?: (meme: SelectedMeme) => void
}

export function ComposerView({
  isForumThreadBody,
  dragging,
  onDragEnter,
  onDragLeave,
  onDragOver,
  onDrop,
  mentionPopup,
  mentionPresentation,
  mentionPagination,
  channelRefPopup,
  channelRefPresentation,
  channelRefRetry,
  replyingTo,
  onCancelReply,
  pendingFiles,
  removePendingFile,
  fileInputRef,
  onFileSelect,
  editor,
  editorContent,
  placeholder,
  showPlaceholder = false,
  hideAttach,
  showSend,
  sending = false,
  sendDisabled,
  memesTriggerVisible = false,
  memesDisabled = false,
  inputTestId,
  sendTestId,
  attachTestId,
  fileInputTestId,
  outerClassName,
  trayScopeKey,
  onSend,
  onUploadFile,
  onSelectMeme,
}: ComposerViewProps) {
  const hydratedClient = useHydratedClient()
  const nativeMobile = hydratedClient && isMobile()
  const showAndroidAttachmentMenu = hydratedClient && shouldShowMobileAttachmentMenu()
  const hoverCapable = useHoverCapable()
  const queryClient = useContext(QueryClientContext)
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const [memesOpen, setMemesOpen] = useState(false)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const photoLibraryInputRef = useRef<HTMLInputElement>(null)
  const showMemesSlot = showSend && Boolean(onSelectMeme) && memesTriggerVisible
  if (!showMemesSlot && memesOpen) setMemesOpen(false)
  const handleAttachmentInputChange: ChangeEventHandler<HTMLInputElement> = (event) => {
    onFileSelect(event)
    event.currentTarget.value = ""
  }
  const warmMemesPicker = () => {
    void memesPopoverLazy.preload().catch(() => undefined)
    if (queryClient) void prefetchMemes(queryClient)
  }
  const memesTriggerButton = (
    <Button
      variant="ghost" size="icon" type="button" data-testid={tid.composerMemesTrigger}
      data-send-active={!sendDisabled ? "true" : undefined}
      disabled={memesDisabled} aria-label="Open memes"
      onPointerEnter={warmMemesPicker} onPointerDown={warmMemesPicker} onFocus={warmMemesPicker}
      className="community-composer-memes absolute right-12 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground sm:right-11"
    >
      <Sticker className="size-5" />
    </Button>
  )
  const preserveEditorFocusOnMouseDown: MouseEventHandler<HTMLElement> = (event) => {
    if (event.button === 0 && editor?.isFocused) event.preventDefault()
  }
  const handleAndroidAttachItemClick = (
    event: Parameters<NonNullable<ComponentProps<typeof DropdownMenuItem>["onClick"]>>[0],
    action: () => void,
  ) => {
    if (editor?.isFocused) {
      event.preventBaseUIHandler()
      setAttachMenuOpen(false)
    }
    action()
  }
  const androidAttachTriggerButton = (
    <Button
      variant="ghost"
      size="icon"
      type="button"
      data-testid={attachTestId ?? tid.composerAttach}
      aria-label="Add file"
      className="absolute left-2 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground"
      onMouseDown={preserveEditorFocusOnMouseDown}
    />
  )
  const composerRadius = "rounded-(--community-composer-top-radius)"

  return (
    <div
      style={nativeMobile && !isForumThreadBody && !outerClassName ? { paddingBottom: "0.25rem" } : undefined}
      className={
        outerClassName
          ?? (isForumThreadBody
            ? "relative"
            : COMPOSER_OUTER_CLASS)
      }
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <CommunityMentionList
        state={mentionPopup}
        presentation={mentionPresentation}
        pagination={mentionPagination}
      />
      <ChannelRefList
        state={channelRefPopup}
        presentation={channelRefPresentation}
        onRetry={channelRefRetry}
      />

      {replyingTo && (
        <div
          data-slot="composer-reply-bar"
          className={replyBarClassName(pendingFiles.length > 0, true)}
        >
          <div
            data-slot="composer-reply-preview"
            className="min-w-0 flex-1 truncate"
          >
            <ReplyPreviewContent replyingTo={replyingTo} />
          </div>
          <IconButton variant="ghost" size="icon"
            onClick={onCancelReply}
            className="ml-auto grid size-6 shrink-0 place-items-center rounded-full hover:bg-foreground/10 hover:text-foreground max-sm:after:-inset-y-2.5 sm:size-4"
            tooltip="Cancel reply"
          >
            <X className="size-3.5" />
          </IconButton>
        </div>
      )}

      {pendingFiles.length > 0 && (
        <div
          data-slot="composer-pending-attachments"
          className={attachmentsTrayClassName(Boolean(replyingTo), true)}
        >
          {pendingFiles.map((pendingFile, index) => (
            <PendingAttachmentChip
              key={pendingFile.draftId ?? index}
              pendingFile={pendingFile}
              hoverCapable={hoverCapable}
              onRemove={() => removePendingFile(index)}
            />
          ))}
        </div>
      )}

      <div
        data-slot="community-composer-base"
        className={`pointer-events-auto relative z-1 ${
          isForumThreadBody
            ? "bg-transparent ring-0"
            : "bg-muted shadow-(--e1) ring-1 ring-border/40 transition-shadow focus-within:ring-2 focus-within:ring-ring/60"
        } ${composerRadius}`}
      >
        <ComposerTrayExitOverlay
          scopeKey={trayScopeKey}
          replyingTo={replyingTo}
          pendingFiles={pendingFiles}
        />
        {dragging && (
          <div
            className={`alook-fade-in pointer-events-none absolute inset-0 z-10 grid place-items-center border-2 border-dashed border-ring bg-background/80 ${composerRadius}`}
          >
            <p className="text-sm font-medium text-muted-foreground">
              Drop files here
            </p>
          </div>
        )}
        <input
          data-testid={fileInputTestId ?? tid.composerFileInput}
          ref={fileInputRef}
          type="file"
          multiple
          onChange={onFileSelect}
          className="hidden"
        />
        {showAndroidAttachmentMenu && (
          <>
            <input
              ref={cameraInputRef}
              data-slot="composer-camera-input"
              type="file"
              accept="image/*"
              capture="environment"
              onChange={handleAttachmentInputChange}
              className="hidden"
            />
            <input
              ref={photoLibraryInputRef}
              data-slot="composer-photo-library-input"
              type="file"
              accept="image/*,video/*"
              multiple
              onChange={handleAttachmentInputChange}
              className="hidden"
            />
          </>
        )}
        <div
          data-alook="composer"
          className={`chat-composer relative py-3 ${
            isForumThreadBody
              ? "px-2"
              : showSend ? (showMemesSlot ? "pl-12 pr-25 sm:pr-24" : "pl-12 pr-16 sm:pr-14") : "px-12"
          }`}
          data-testid={inputTestId ?? tid.composerInput}
          onClick={(event) => {
            if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return
            if (event.target.closest("button,a,input,textarea,select,[role='button'],[role='link'],[contenteditable='true']")) return
            editor?.commands.focus()
          }}
        >
          {editorContent ?? (
            <div className="relative">
              <ScrollArea
                viewportClassName={`${isForumThreadBody ? "max-h-60" : "max-h-48"} min-h-6 text-base chat-input-line-height outline-none`}
              >
                <EditorContent
                  editor={editor}
                  className="min-h-6 outline-none"
                />
              </ScrollArea>
              {placeholder && (
                <div
                  aria-hidden="true"
                  data-slot="composer-placeholder"
                  data-placeholder={placeholder}
                  data-visible={showPlaceholder ? "true" : "false"}
                  className="chat-placeholder-overlay text-base select-none"
                />
              )}
            </div>
          )}
        </div>
        {!hideAttach && (
          showAndroidAttachmentMenu ? (
            <DropdownMenu
              modal={false}
              highlightItemOnHover={false}
              open={attachMenuOpen}
              onOpenChange={setAttachMenuOpen}
            >
              {hoverCapable ? (
                <Tooltip>
                  <DropdownMenuTrigger render={<TooltipTrigger render={androidAttachTriggerButton} />}>
                    <PlusCircle className="size-5" />
                  </DropdownMenuTrigger>
                  <TooltipContent>Add file</TooltipContent>
                </Tooltip>
              ) : (
                <DropdownMenuTrigger render={androidAttachTriggerButton}>
                  <PlusCircle className="size-5" />
                </DropdownMenuTrigger>
              )}
              <DropdownMenuContent
                side="top"
                align="start"
                sideOffset={8}
                initialFocus={(openType) => openType === "keyboard"}
                onMouseDown={preserveEditorFocusOnMouseDown}
                className="w-48"
                data-slot="composer-attach-menu"
              >
                <DropdownMenuItem
                  className="min-h-11 gap-2.5 px-2.5"
                  onClick={(event) => handleAndroidAttachItemClick(event, () => cameraInputRef.current?.click())}
                >
                  <Camera className="size-4 text-muted-foreground" />
                  <span>Take photo</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11 gap-2.5 px-2.5"
                  onClick={(event) => handleAndroidAttachItemClick(event, () => photoLibraryInputRef.current?.click())}
                >
                  <ImageIcon className="size-4 text-muted-foreground" />
                  <span>Photo library</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11 gap-2.5 px-2.5"
                  onClick={(event) => handleAndroidAttachItemClick(event, onUploadFile)}
                >
                  <FileIcon className="size-4 text-muted-foreground" />
                  <span>Choose files</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <IconButton variant="ghost" size="icon"
              type="button"
              data-testid={attachTestId ?? tid.composerAttach}
              className="absolute left-2 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
              tooltip="Add file"
              onPointerDown={(event) => {
                if (event.isPrimary && event.button === 0 && editor?.isFocused) event.preventDefault()
              }}
              onMouseDown={(event) => {
                if (event.button === 0 && editor?.isFocused) event.preventDefault()
              }}
              onClick={onUploadFile}
            >
              <PlusCircle className="size-5" />
            </IconButton>
          )
        )}
        {showMemesSlot && onSelectMeme && (
          <Popover open={memesOpen} onOpenChange={setMemesOpen}>
            {hoverCapable ? (
              <Tooltip>
                <PopoverTrigger render={<TooltipTrigger render={memesTriggerButton} />} />
                <TooltipContent>Memes</TooltipContent>
              </Tooltip>
            ) : (
              <PopoverTrigger render={memesTriggerButton} />
            )}
            <PopoverContent
              data-alook-memes-popover=""
              side="top"
              align="end"
              alignOffset={sendDisabled ? -42 : -54}
              sideOffset={16}
              collisionPadding={{ top: 8, bottom: 8, left: 12, right: 12 }}
              collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
              initialFocus={(openType) => openType === "keyboard"}
              aria-label="Memes"
              className="flex max-h-[min(22rem,var(--available-height,calc(100dvh-var(--app-shell-top,0px)-6rem)))] w-auto max-w-[min(24rem,var(--available-width,calc(100vw-1.5rem)))] flex-col overflow-hidden p-0 sm:max-w-[min(20rem,var(--available-width,calc(100vw-1.5rem)))]"
            >
              <memesPopoverLazy.Component loadControl={{ active: memesOpen, dismiss: () => setMemesOpen(false) }} open={memesOpen} onSelectMeme={onSelectMeme} onClose={() => setMemesOpen(false)} />
            </PopoverContent>
          </Popover>
        )}
        {showSend && (
          <ComposerSendButton
            testId={sendTestId ?? tid.composerSend}
            disabled={sendDisabled}
            sending={sending}
            onClick={onSend}
          />
        )}
      </div>
    </div>
  )
}

export function ComposerSkeleton() {
  const nativeMobile = useHydratedClient() && isMobile()
  return (
    <div className={COMPOSER_OUTER_CLASS} style={nativeMobile ? { paddingBottom: "0.25rem" } : undefined}>
      <SkeletonGroup className="relative rounded-(--community-composer-top-radius) bg-muted py-3 px-12 shadow-(--e1) ring-1 ring-border/40">
        <Skeleton className="h-6 w-2/5 rounded" />
        <Skeleton className="absolute left-2 bottom-2 size-8 rounded-full" />
        <Skeleton className="absolute right-2 bottom-2 size-8 rounded-full" />
      </SkeletonGroup>
    </div>
  )
}
