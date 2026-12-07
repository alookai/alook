"use client"

import * as React from "react"
import { XIcon } from "@/components/icons/lucide";

import { IconButton } from "@/components/ui/icon-button"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import {
  SheetResizeHandle,
  useSheetResize,
} from "@/components/ui/sheet-resize-handle"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { cn } from "@/lib/utils"

const COMMUNITY_SHEET_WIDTH = 480
const COMMUNITY_SHEET_MIN_WIDTH = 320

type CommunitySheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenChangeComplete?: (open: boolean) => void
  dirty?: boolean
  title: React.ReactNode
  description?: React.ReactNode
  headerLeading?: React.ReactNode
  headerSubbar?: React.ReactNode
  footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
  children: React.ReactNode
  bodyClassName?: string
  bodyViewportClassName?: string
  bodyScrollable?: boolean
  bodyRef?: React.Ref<HTMLDivElement>
  desktopWidth?: number
  resizable?: boolean
  closeLabel?: string
  contentTestId?: string
  bodyTestId?: string
}

export function CommunitySheet({
  open,
  onOpenChange,
  onOpenChangeComplete,
  dirty = false,
  title,
  description,
  headerLeading,
  headerSubbar,
  footer,
  children,
  bodyClassName,
  bodyViewportClassName,
  bodyScrollable,
  bodyRef,
  desktopWidth = COMMUNITY_SHEET_WIDTH,
  resizable = false,
  closeLabel = "Close",
  contentTestId,
  bodyTestId,
}: CommunitySheetProps) {
  const onOpen = React.useCallback(() => onOpenChange(true), [onOpenChange])
  const onClose = React.useCallback(() => onOpenChange(false), [onOpenChange])
  const closeGuard = useUnsavedCloseGuard({
    open,
    dirty,
    onOpen,
    onClose,
  })
  const requestClose = React.useCallback(() => closeGuard.requestClose(), [closeGuard])

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={closeGuard.onOpenChange}
        onOpenChangeComplete={onOpenChangeComplete}
        modal
      >
        {resizable ? (
          <ResizableCommunitySheetContent
            title={title}
            description={description}
            headerLeading={headerLeading}
            headerSubbar={headerSubbar}
            footer={footer}
            bodyClassName={bodyClassName}
            bodyViewportClassName={bodyViewportClassName}
            bodyScrollable={bodyScrollable}
            bodyRef={bodyRef}
            desktopWidth={desktopWidth}
            closeLabel={closeLabel}
            contentTestId={contentTestId}
            bodyTestId={bodyTestId}
            requestClose={requestClose}
          >
            {children}
          </ResizableCommunitySheetContent>
        ) : (
          <CommunitySheetContent
            width={clampDesktopWidth(desktopWidth)}
            maxWidth="80vw"
            title={title}
            description={description}
            headerLeading={headerLeading}
            headerSubbar={headerSubbar}
            footer={footer}
            bodyClassName={bodyClassName}
            bodyViewportClassName={bodyViewportClassName}
            bodyScrollable={bodyScrollable}
            bodyRef={bodyRef}
            closeLabel={closeLabel}
            contentTestId={contentTestId}
            bodyTestId={bodyTestId}
            requestClose={requestClose}
          >
            {children}
          </CommunitySheetContent>
        )}
      </Sheet>
      {dirty || closeGuard.confirmOpen ? (
        <UnsavedChangesDialog
          open={closeGuard.confirmOpen}
          onKeepEditing={closeGuard.cancelDiscard}
          onDiscard={closeGuard.confirmDiscard}
        />
      ) : null}
    </>
  )
}

type CommunitySheetContentProps = Pick<
  CommunitySheetProps,
  | "title"
  | "description"
  | "headerLeading"
  | "headerSubbar"
  | "footer"
  | "children"
  | "bodyClassName"
  | "bodyViewportClassName"
  | "bodyScrollable"
  | "bodyRef"
  | "closeLabel"
  | "contentTestId"
  | "bodyTestId"
> & {
  width: number
  maxWidth: string
  requestClose: () => void
  resize?: React.ComponentProps<typeof SheetResizeHandle>
}

function CommunitySheetContent({
  width,
  maxWidth,
  resize,
  title,
  description,
  headerLeading,
  headerSubbar,
  footer,
  children,
  bodyClassName,
  bodyViewportClassName,
  bodyScrollable,
  bodyRef,
  closeLabel,
  contentTestId,
  bodyTestId,
  requestClose,
}: CommunitySheetContentProps) {
  const footerContent = typeof footer === "function" ? footer(requestClose) : footer

  return (
    <SheetContent
      data-testid={contentTestId}
      side="right"
      showOverlay
      showCloseButton={false}
      style={{
        "--community-sheet-width": `${width}px`,
        "--community-sheet-max-width": maxWidth,
        maxWidth: "none",
      } as React.CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-[clamp(20rem,var(--community-sheet-width),min(var(--community-sheet-max-width),calc(var(--app-safe-width)-1rem)))] data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
      )}
    >
      {resize && <SheetResizeHandle {...resize} />}
      <SheetHeader className="pr-14 sm:pr-14">
        {headerLeading == null ? (
          <>
            <SheetTitle className="truncate">{title}</SheetTitle>
            {description != null && <SheetDescription>{description}</SheetDescription>}
          </>
        ) : (
          <div className="flex min-w-0 items-start gap-3">
            <div data-slot="sheet-header-leading" className="shrink-0">{headerLeading}</div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <SheetTitle className="truncate">{title}</SheetTitle>
              {description != null && <SheetDescription>{description}</SheetDescription>}
            </div>
          </div>
        )}
      </SheetHeader>
      {headerSubbar}
      <SheetBody ref={bodyRef} data-testid={bodyTestId} className={bodyClassName} viewportClassName={bodyViewportClassName} scrollable={bodyScrollable}>
        {children}
      </SheetBody>
      {footerContent != null && (
        <SheetFooter className="flex-row items-center justify-end">
          {footerContent}
        </SheetFooter>
      )}
      <IconButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip={closeLabel}
        className="absolute top-0.5 right-0.5 z-20 size-11 sm:top-3 sm:right-3 sm:size-7"
        aria-label={closeLabel}
        onClick={requestClose}
      >
        <XIcon />
        <span className="sr-only">{closeLabel}</span>
      </IconButton>
    </SheetContent>
  )
}

type ResizableCommunitySheetContentProps = Omit<
  CommunitySheetContentProps,
  "width" | "maxWidth" | "resize"
> & { desktopWidth: number }

function ResizableCommunitySheetContent({
  desktopWidth,
  ...props
}: ResizableCommunitySheetContentProps) {
  const resize = useSheetResize({ defaultWidth: clampDesktopWidth(desktopWidth) })

  return (
    <CommunitySheetContent {...props} width={resize.width} maxWidth="80vw" resize={resize} />
  )
}

function clampDesktopWidth(width: number): number {
  return Number.isFinite(width)
    ? Math.max(COMMUNITY_SHEET_MIN_WIDTH, width)
    : COMMUNITY_SHEET_WIDTH
}
