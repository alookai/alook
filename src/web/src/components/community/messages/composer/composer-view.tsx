"use client"

import { community_messages_composer_replying_to } from "#paraglide/messages/community_messages_composer_replying_to"
import { community_messages_attachment_prepare_failed } from "#paraglide/messages/community_messages_attachment_prepare_failed"
import { community_messages_attachment_preparing } from "#paraglide/messages/community_messages_attachment_preparing"
import { community_messages_artifact_type_skill } from "#paraglide/messages/community_messages_artifact_type_skill"
import { community_messages_composer_add_file } from "#paraglide/messages/community_messages_composer_add_file"
import { community_messages_composer_cancel_reply } from "#paraglide/messages/community_messages_composer_cancel_reply"
import { community_messages_composer_choose_files } from "#paraglide/messages/community_messages_composer_choose_files"
import { community_messages_composer_drop_files } from "#paraglide/messages/community_messages_composer_drop_files"
import { community_messages_composer_photo_library } from "#paraglide/messages/community_messages_composer_photo_library"
import { community_messages_composer_remove_file } from "#paraglide/messages/community_messages_composer_remove_file"
import { community_messages_composer_remove_skill } from "#paraglide/messages/community_messages_composer_remove_skill"
import { community_messages_composer_take_photo } from "#paraglide/messages/community_messages_composer_take_photo"
import { community_messages_memes_label } from "#paraglide/messages/community_messages_memes_label"
import { community_messages_memes_open_aria } from "#paraglide/messages/community_messages_memes_open_aria"
import { errors_lazy_target_memes } from "#paraglide/messages/errors_lazy_target_memes"
import {
  useContext,
  useRef,
  useState,
  type ChangeEventHandler,
  type ComponentProps,
  type DragEventHandler,
  type MouseEventHandler,
  type PointerEventHandler,
  type RefObject,
  type ReactNode,
} from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { EditorContent, type Editor } from "@tiptap/react"
import { Blocks, Camera, FileIcon, ImageIcon, LoaderCircle, PlusCircle, Sticker, X } from "@/components/icons/lucide";
import { isMobile } from "@alook/shared/mode"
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
import { cn } from "@/lib/utils"
import { isVideoUploadFile } from "@/lib/community/media/video-upload-prep"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import type { SkillPickerCandidate } from "@/hooks/community/use-composer-skill-picker"
import type { ComposerReplyTarget, MentionCandidateSource } from "./composer-types"
import { ChannelRefList, CommunityMentionList } from "./composer-suggestion-popups"
import { ComposerSendButton } from "./composer-send-button"
import type { SelectedMeme } from "./memes-popover-content"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useComposerHeightMotion } from "@/hooks/use-surface-continuity-motion"
import { useComposerImeTelemetry } from "@/lib/community/messages/composer-ime-telemetry"

const COMPOSER_OUTER_CLASS =
  "relative pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pb-3 pt-0"

const ATTACHMENT_CHIP_CLASS =
  "group relative flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border border-border/70 bg-background px-2 py-1.5 text-xs sm:min-h-9.5 sm:gap-2 sm:rounded-md sm:px-2.5 sm:py-2"

function ReplyPreviewContent({ replyingTo }: { replyingTo: ComposerReplyTarget }) {
  return (
    <>
      {community_messages_composer_replying_to()}{" "}
      <span className="font-medium text-foreground">
        {replyingTo.authorName}
      </span>
      <span aria-hidden="true"> · </span>
      <span className="text-foreground/70">{replyingTo.text}</span>
    </>
  )
}

function MemesPopoverSkeleton() {
  return (
    <SkeletonGroup
      role="status"
      aria-label={community_messages_memes_label()}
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
  { stage: "memes", displayLabel: errors_lazy_target_memes },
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
  const hasPreviewableMedia = isImage || isVideoUploadFile(pendingFile.file)
  const thumbnailUrl = hasPreviewableMedia && !pendingFile.preparing && !pendingFile.preparationFailed && pendingFile.thumbnailUrl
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
          className="size-5 shrink-0 rounded-xs object-cover ring-1 ring-foreground/8"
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
          {community_messages_attachment_preparing()}
        </span>
      )}
      <IconButton
        variant="ghost"
        size="icon"
        onClick={onRemove}
        className="grid size-6 shrink-0 place-items-center rounded-full hover:bg-destructive/10 hover:text-destructive sm:size-4"
        tooltip={community_messages_composer_remove_file()}
      >
        <X className="size-3" />
      </IconButton>
      {pendingFile.preparationFailed && (
        <span role="alert" className="basis-full text-destructive">
          {community_messages_attachment_prepare_failed()}
        </span>
      )}
    </div>
  )
}

function PendingSkillChip({ page, onRemove }: { page: AlookPageEmbed; onRemove?: () => void }) {
  return (
    <div
      data-slot="composer-pending-skill-chip"
      className={cn(
        "col-span-2 inline-flex w-fit max-w-full items-center gap-2 rounded-xl bg-muted/60",
        "px-2.5 py-1.5 ring-1 ring-inset ring-border sm:col-span-1 sm:max-w-64",
      )}
    >
      <Blocks className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 truncate text-xs font-medium leading-snug text-foreground">
        {page.title}
      </span>
      <span className="hidden shrink-0 text-2xs leading-snug text-muted-foreground sm:inline">
        {community_messages_artifact_type_skill()}
      </span>
      <IconButton
        type="button"
        variant="ghost"
        size="icon-xs"
        onClick={onRemove}
        tooltip={community_messages_composer_remove_skill()}
        className="size-5 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
      >
        <X className="size-3" aria-hidden="true" />
      </IconButton>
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
  slashSkills?: readonly SkillPickerCandidate[]
  onSelectSlashSkill?: (skill: SkillPickerCandidate) => void
  pendingPage?: AlookPageEmbed | null
  onRemovePendingPage?: () => void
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
  preserveFocusOnSend?: boolean
  sending?: boolean
  sendDisabled: boolean
  memesTriggerVisible?: boolean
  memesDisabled?: boolean
  inputTestId?: string
  sendTestId?: string
  attachTestId?: string
  fileInputTestId?: string
  outerClassName?: string
  motionScopeKey?: string
  onSend: () => void
  onUploadFile: () => void
  onSelectMeme?: (meme: SelectedMeme) => void
  onEarlyInputPointerDown?: () => void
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
  slashSkills,
  onSelectSlashSkill,
  pendingPage,
  onRemovePendingPage,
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
  preserveFocusOnSend = true,
  sending = false,
  sendDisabled,
  memesTriggerVisible = false,
  memesDisabled = false,
  inputTestId,
  sendTestId,
  attachTestId,
  fileInputTestId,
  outerClassName,
  motionScopeKey,
  onSend,
  onUploadFile,
  onSelectMeme,
  onEarlyInputPointerDown,
}: ComposerViewProps) {
  const hydratedClient = useHydratedClient()
  const imeTelemetry = useComposerImeTelemetry()
  const nativeMobile = hydratedClient && isMobile()
  const showAndroidAttachmentMenu = hydratedClient && shouldShowMobileAttachmentMenu()
  const hoverCapable = useHoverCapable()
  const queryClient = useContext(QueryClientContext)
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const [memesOpen, setMemesOpen] = useState(false)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const photoLibraryInputRef = useRef<HTMLInputElement>(null)
  const heightSlotRef = useRef<HTMLDivElement>(null)
  const composerBaseRef = useRef<HTMLDivElement>(null)
  const contentClipRef = useRef<HTMLDivElement>(null)
  const contentMeasureRef = useRef<HTMLDivElement>(null)
  const hasPendingTray = pendingFiles.length > 0 || Boolean(pendingPage)
  const failedPendingFileCount = pendingFiles.reduce((count, file) => count + (file.preparationFailed ? 1 : 0), 0)
  const trayMorphKey = `${replyingTo ? 1 : 0}:${pendingFiles.length}:${pendingPage?.id ?? ""}:${failedPendingFileCount}`
  useComposerHeightMotion({
    slotRef: heightSlotRef,
    baseRef: composerBaseRef,
    clipRef: contentClipRef,
    contentRef: contentMeasureRef,
    scopeKey: motionScopeKey,
    morphKey: trayMorphKey,
    enabled: !isForumThreadBody,
  })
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
      disabled={memesDisabled} aria-label={community_messages_memes_open_aria()}
      onPointerEnter={warmMemesPicker} onPointerDown={warmMemesPicker} onFocus={warmMemesPicker}
      className="community-composer-memes alook-btn-touch absolute right-12 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground sm:right-11"
    >
      <Sticker className="size-5" />
    </Button>
  )
  const preserveEditorFocusOnPointerDown: PointerEventHandler<HTMLElement> = (event) => {
    if (event.isPrimary && event.button === 0 && editor?.isFocused) event.preventDefault()
  }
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
      aria-label={community_messages_composer_add_file()}
      className="alook-btn-touch absolute left-2 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground"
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
        skills={slashSkills}
        onSelectSkill={onSelectSlashSkill}
      />

      <div ref={heightSlotRef} data-slot="composer-height-slot" className="relative flex flex-col justify-end">
        <div
          ref={composerBaseRef}
          data-slot="community-composer-base"
          className={`pointer-events-auto relative ${
            isForumThreadBody
              ? "bg-transparent ring-0"
              : "bg-muted shadow-(--e1) ring-1 ring-border/40 transition-shadow focus-within:ring-2 focus-within:ring-ring/60"
          } ${composerRadius}`}
        >
          {dragging && (
            <div
              className={`alook-fade-in pointer-events-none absolute inset-0 z-10 grid place-items-center border-2 border-dashed border-ring bg-background/80 ${composerRadius}`}
            >
              <p className="text-sm font-medium text-muted-foreground">
                {community_messages_composer_drop_files()}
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
          <div ref={contentClipRef} className={composerRadius}>
            <div ref={contentMeasureRef} data-slot="composer-content" className="shrink-0">
            {replyingTo && (
              <div
                data-slot="composer-reply-bar"
                className={`flex items-center gap-2 px-3.5 pt-3 text-xs text-muted-foreground ${
                  hasPendingTray ? "pb-1" : "pb-1.5 sm:pb-0"
                }`}
              >
                <div
                  data-slot="composer-reply-preview"
                  className="min-w-0 flex-1 truncate"
                >
                  <ReplyPreviewContent replyingTo={replyingTo} />
                </div>
                <IconButton
                  variant="ghost"
                  size="icon"
                  onClick={onCancelReply}
                  className="ml-auto grid size-6 shrink-0 place-items-center rounded-full hover:bg-foreground/10 hover:text-foreground max-sm:-mr-1 sm:size-4"
                  tooltip={community_messages_composer_cancel_reply()}
                >
                  <X className="size-3.5" />
                </IconButton>
              </div>
            )}
            {hasPendingTray && (
              <div
                data-slot="composer-pending-attachments"
                className={`grid grid-cols-2 items-start gap-2 sm:flex sm:flex-wrap ${
                  isForumThreadBody
                    ? "px-2 pt-2 pb-1"
                    : `${replyingTo ? "pt-1" : "pt-3"} px-3 pb-2 sm:pb-0.5`
                }`}
              >
                {pendingPage && (
                  <PendingSkillChip
                    page={pendingPage}
                    onRemove={onRemovePendingPage}
                  />
                )}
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
              data-alook="composer"
              className={`chat-composer relative py-3 ${
                isForumThreadBody
                  ? "px-2"
                  : showSend ? (showMemesSlot ? "pl-12 pr-25 sm:pr-24" : "pl-12 pr-16 sm:pr-14") : "px-12"
              }`}
              data-testid={inputTestId ?? tid.composerInput}
              onPointerDown={!editor && onEarlyInputPointerDown ? onEarlyInputPointerDown : undefined}
              onCompositionStart={imeTelemetry.onCompositionStart}
              onCompositionEnd={imeTelemetry.onCompositionEnd}
              onBlur={imeTelemetry.onBlur}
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
            </div>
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
                  <TooltipContent>{community_messages_composer_add_file()}</TooltipContent>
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
                  <span>{community_messages_composer_take_photo()}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11 gap-2.5 px-2.5"
                  onClick={(event) => handleAndroidAttachItemClick(event, () => photoLibraryInputRef.current?.click())}
                >
                  <ImageIcon className="size-4 text-muted-foreground" />
                  <span>{community_messages_composer_photo_library()}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11 gap-2.5 px-2.5"
                  onClick={(event) => handleAndroidAttachItemClick(event, onUploadFile)}
                >
                  <FileIcon className="size-4 text-muted-foreground" />
                  <span>{community_messages_composer_choose_files()}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <IconButton variant="ghost" size="icon"
              type="button"
              data-testid={attachTestId ?? tid.composerAttach}
              className="alook-btn-touch absolute left-2 bottom-2 grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
              tooltip={community_messages_composer_add_file()}
              onPointerDown={preserveEditorFocusOnPointerDown}
              onMouseDown={preserveEditorFocusOnMouseDown}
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
                <TooltipContent>{community_messages_memes_label()}</TooltipContent>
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
              aria-label={community_messages_memes_label()}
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
            onPointerDown={preserveFocusOnSend ? preserveEditorFocusOnPointerDown : undefined}
            onMouseDown={preserveFocusOnSend ? preserveEditorFocusOnMouseDown : undefined}
            onClick={onSend}
          />
        )}
        </div>
      </div>
    </div>
  )
}

export { ComposerSkeleton } from "./composer-static-shell"
