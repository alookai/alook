"use client"

import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import {
  community_channels_forum_edit_tags_for_aria,
} from "#paraglide/messages/community_channels_forum_edit_tags_for_aria"
import { community_channels_forum_tag_add_aria } from "#paraglide/messages/community_channels_forum_tag_add_aria"
import {
  community_channels_forum_tag_add_named_aria,
} from "#paraglide/messages/community_channels_forum_tag_add_named_aria"
import {
  community_channels_forum_tag_remove_named_aria,
} from "#paraglide/messages/community_channels_forum_tag_remove_named_aria"
import { community_channels_forum_tags_empty } from "#paraglide/messages/community_channels_forum_tags_empty"
import { community_channels_forum_tags_heading } from "#paraglide/messages/community_channels_forum_tags_heading"
import { community_channels_forum_tags_hint } from "#paraglide/messages/community_channels_forum_tags_hint"
import { community_channels_forum_tags_max } from "#paraglide/messages/community_channels_forum_tags_max"
import { community_messages_annotate_action_add } from "#paraglide/messages/community_messages_annotate_action_add"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type RefObject,
} from "react"
import { X } from "@/components/icons/lucide";
import { FORUM_ARCHIVE_TAG, MAX_FORUM_TAG_LENGTH, MAX_FORUM_TAGS_PER_POST } from "@alook/shared"
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Popover, PopoverContent, PopoverPopup, PopoverPortal, PopoverPositioner, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useBreakpoint, type Breakpoint } from "@/hooks/use-mobile"
import { onEnterSubmit } from "@/lib/ime"
import { tid } from "@/lib/community/testids"
import { tagColorClassName, tagColorStyle } from "@/lib/community/channels/tag-color"
import { cn } from "@/lib/utils"

type ResolvedShell = Exclude<Breakpoint, "unknown">

type TagEditorBodyProps = {
  selected: string[]
  draft: string
  ordinaryChips: string[]
  ordinaryTagCount: number
  busy: boolean
  mobile: boolean
  inputRef: RefObject<HTMLInputElement | null>
  onDraftChange: (value: string) => void
  onToggle: (tag: string) => void
  onAddDraft: () => void
}

function PostTagEditorBody({
  selected,
  draft,
  ordinaryChips,
  ordinaryTagCount,
  busy,
  mobile,
  inputRef,
  onDraftChange,
  onToggle,
  onAddDraft,
}: TagEditorBodyProps) {
  const atTagLimit = ordinaryTagCount >= MAX_FORUM_TAGS_PER_POST
  const content = (
    <>
      <div className="space-y-1.5">
        <p className="text-xs font-medium text-muted-foreground">
          {community_channels_forum_tags_heading()}
        </p>

        <div
          className="flex flex-wrap items-center gap-1.5"
        >
          {ordinaryChips.length === 0 ? (
            <p className="text-xs text-muted-foreground">{community_channels_forum_tags_empty()}</p>
          ) : ordinaryChips.map((tag) => {
            const active = selected.includes(tag)
            const additionBlocked = !active && (
              ordinaryTagCount >= MAX_FORUM_TAGS_PER_POST
              || tag.length > MAX_FORUM_TAG_LENGTH
            )
            return (
              <Button variant="ghost" size="sm"
                key={tag}
                type="button"
                data-testid={tid.forumTagDialogChip(tag)}
                disabled={busy || additionBlocked}
                aria-label={
                  active
                    ? community_channels_forum_tag_remove_named_aria({ tag })
                    : community_channels_forum_tag_add_named_aria({ tag })
                }
                title={`#${tag}`}
                style={tagColorStyle(tag)}
                className={cn(
                  "inline-flex max-w-full min-w-0 items-center rounded-lg px-2 py-1 text-xs outline-none transition-opacity active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40",
                  tagColorClassName,
                  active ? "opacity-100 ring-1 ring-current/20" : "opacity-55 hover:opacity-80",
                )}
                onClick={() => onToggle(tag)}
              >
                <span className="min-w-0 truncate">#{tag}</span>
                {active && <X aria-hidden="true" className="ml-1 size-3 shrink-0" />}
              </Button>
            )
          })}

          {mobile && (
            <div className="relative min-w-0 basis-full">
              <Input
                ref={inputRef}
                autoFocus
                aria-label={community_channels_forum_tag_add_aria()}
                data-testid={tid.forumTagDialogInput}
                value={draft}
                onChange={(event) => onDraftChange(event.target.value.slice(0, MAX_FORUM_TAG_LENGTH))}
                onKeyDown={onEnterSubmit(onAddDraft)}
                maxLength={MAX_FORUM_TAG_LENGTH}
                placeholder={community_channels_forum_tag_add_aria()}
                className="h-11 border-0 bg-transparent px-1 pr-16 text-sm shadow-none focus-visible:border-transparent focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent dark:disabled:bg-transparent"
                disabled={busy || atTagLimit}
              />
              <span className="pointer-events-none absolute inset-y-0 right-1 flex items-center text-2xs text-muted-foreground">
                {busy
                  ? community_settings_saving()
                  : atTagLimit
                    ? community_channels_forum_tags_max({ count: MAX_FORUM_TAGS_PER_POST })
                    : community_messages_annotate_action_add()}
              </span>
            </div>
          )}
        </div>
      </div>

      {!mobile && (
        <>
          <Input
            ref={inputRef}
            aria-label={community_channels_forum_tag_add_aria()}
            data-testid={tid.forumTagDialogInput}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value.slice(0, MAX_FORUM_TAG_LENGTH))}
            onKeyDown={onEnterSubmit(onAddDraft)}
            maxLength={MAX_FORUM_TAG_LENGTH}
            placeholder={community_channels_forum_tag_add_aria()}
            className="h-8 text-sm"
            disabled={busy || atTagLimit}
          />

          <p className="text-right text-2xs text-muted-foreground">
            {busy ? community_settings_saving() : community_channels_forum_tags_hint()}
          </p>
        </>
      )}
    </>
  )
  if (mobile) {
    return (
      <ScrollArea
        className="min-h-0 flex-1"
        viewportProps={{ "data-testid": tid.forumTagDialogBody }}
        contentClassName="space-y-3 px-3 pt-1 pb-3"
      >
        {content}
      </ScrollArea>
    )
  }
  return (
    <div
      data-testid={tid.forumTagDialogBody}
      className="space-y-3"
    >
      {content}
    </div>
  )
}

export function PostTagDialog({
  trigger,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  anchor,
  postName,
  current,
  allTags,
  onSave,
  saving,
}: {
  trigger?: ReactElement
  open?: boolean
  onOpenChange?: (open: boolean) => void
  anchor?: HTMLElement | null
  postName: string
  current: string[]
  allTags: string[]
  onSave: (tags: string[]) => Promise<void> | void
  saving?: boolean
}) {
  const breakpoint = useBreakpoint()
  const shell: ResolvedShell | null = breakpoint === "unknown" ? null : breakpoint
  const activeShellRef = useRef<ResolvedShell | null>(shell)
  const controlled = controlledOpen !== undefined

  const [uncontrolledOpen, setUncontrolledOpen] = useAtom(useCreateAtom(false))
  const open = controlled ? controlledOpen : uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (!controlled) setUncontrolledOpen(next)
    controlledOnOpenChange?.(next)
  }
  const [baseline, setBaseline] = useAtom(useCreateAtom<string[]>(current))
  const [selected, setSelected] = useAtom(useCreateAtom<string[]>(current))
  const [draft, setDraft] = useAtom(useCreateAtom(""))
  const [committing, setCommitting] = useAtom(useCreateAtom(false))
  const triggerRef = useRef<HTMLButtonElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousShellRef = useRef<ResolvedShell | null>(shell)
  const previousOpenRef = useRef(open)
  const busy = !!saving || committing
  const ordinaryTagCount = selected.filter((tag) => tag !== FORUM_ARCHIVE_TAG).length
  const changed = selected.length !== baseline.length
    || selected.some((tag, index) => tag !== baseline[index])

  useLayoutEffect(() => {
    activeShellRef.current = shell
  }, [shell])

  useEffect(() => {
    if (!open) {
      setBaseline(current)
      setSelected(current)
    }
  }, [current, open, setBaseline, setSelected])

  useEffect(() => {
    const previousShell = previousShellRef.current
    previousShellRef.current = shell
    if (!open || !previousShell || !shell || previousShell === shell) return
    if (!busy && inputRef.current) {
      inputRef.current.focus()
      return
    }
    surfaceRef.current?.focus()
  }, [busy, open, shell])

  useEffect(() => {
    const wasOpen = previousOpenRef.current
    previousOpenRef.current = open
    if (wasOpen && !open) {
      (triggerRef.current ?? anchor)?.focus()
    }
  }, [anchor, open])

  const begin = () => {
    if (open) return
    setBaseline(current)
    setSelected(current)
    setDraft("")
    setOpen(true)
  }

  const finish = () => {
    setOpen(false)
    setDraft("")
  }

  const discard = () => {
    if (busy) return
    setSelected(current)
    finish()
  }

  const toggle = (tag: string) => {
    setSelected((previous) => {
      if (previous.includes(tag)) return previous.filter((candidate) => candidate !== tag)
      const ordinaryCount = previous.filter((candidate) => candidate !== FORUM_ARCHIVE_TAG).length
      if (
        (tag !== FORUM_ARCHIVE_TAG && ordinaryCount >= MAX_FORUM_TAGS_PER_POST)
        || tag.length > MAX_FORUM_TAG_LENGTH
      ) {
        return previous
      }
      return [...previous, tag]
    })
  }

  const addDraft = () => {
    const tag = draft.trim().toLowerCase()
    if (!tag || tag.length > MAX_FORUM_TAG_LENGTH) return
    if (tag === FORUM_ARCHIVE_TAG) {
      setDraft("")
      return
    }
    setSelected((previous) => {
      const ordinaryCount = previous.filter((candidate) => candidate !== FORUM_ARCHIVE_TAG).length
      if (
        previous.includes(tag)
        || ordinaryCount >= MAX_FORUM_TAGS_PER_POST
      ) return previous
      return [...previous, tag]
    })
    setDraft("")
  }

  const closeDesktop = () => {
    if (busy) return
    finish()
    if (!changed) return
    try {
      void Promise.resolve(onSave(selected)).catch(() => undefined)
    } catch {
      return
    }
  }

  const saveMobile = async () => {
    if (busy) return
    if (!changed) {
      finish()
      return
    }
    setCommitting(true)
    try {
      await onSave(selected)
      finish()
    } catch {
      return
    } finally {
      setCommitting(false)
    }
  }

  const onShellOpenChange = (origin: ResolvedShell, nextOpen: boolean) => {
    if (nextOpen) {
      begin()
      return
    }
    if (activeShellRef.current !== origin || busy) return
    if (origin === "mobile") discard()
    else closeDesktop()
  }

  const ordinaryChips = [...new Set([...allTags, ...selected])]
    .filter((tag) => tag !== FORUM_ARCHIVE_TAG)
    .sort()

  const body = (mobile: boolean) => (
    <PostTagEditorBody
      selected={selected}
      draft={draft}
      ordinaryChips={ordinaryChips}
      ordinaryTagCount={ordinaryTagCount}
      busy={busy}
      mobile={mobile}
      inputRef={inputRef}
      onDraftChange={setDraft}
      onToggle={toggle}
      onAddDraft={addDraft}
    />
  )

  if (!shell) return trigger ?? null

  if (shell === "mobile") {
    return (
      <Dialog open={open} onOpenChange={(nextOpen) => onShellOpenChange("mobile", nextOpen)}>
        {trigger && <DialogTrigger ref={triggerRef} render={trigger} />}
        <DialogContent
          ref={surfaceRef}
          data-own-padding=""
          tabIndex={-1}
          showCloseButton={false}
          data-testid={tid.forumTagDialog}
          aria-label={community_channels_forum_edit_tags_for_aria({ name: postName })}
          className="flex max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-sm flex-col gap-0 rounded-2xl p-0"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 shrink-0 items-center gap-1 px-2 py-2">
            <IconButton
              type="button"
              variant="ghost"
              size="icon"
              className="-my-2 size-11 transition-colors sm:my-0 sm:size-7"
              tooltip={community_bots_tasks_close_tooltip()}
              data-testid={tid.forumTagDialogCancel}
              disabled={busy}
              onClick={discard}
            >
              <X aria-hidden="true" />
            </IconButton>
            <DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium">
              {community_channels_forum_tags_heading()}
            </DialogTitle>
            <Button
              type="button"
              variant="ghost"
              className="-my-2 h-11 px-2 font-semibold transition-colors"
              data-testid={tid.forumTagDialogSave}
              disabled={busy}
              onClick={() => void saveMobile()}
            >
              {busy ? community_settings_saving() : tools_codex_save_prefix().trim()}
            </Button>
          </div>

          {body(true)}
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Popover open={open} onOpenChange={(nextOpen) => onShellOpenChange("desktop", nextOpen)}>
      {trigger ? (
        <>
          <PopoverTrigger ref={triggerRef} render={trigger} />
          <PopoverContent
            ref={surfaceRef}
            tabIndex={-1}
            side="bottom"
            align="end"
            className="w-64 space-y-3 p-3"
            data-testid={tid.forumTagDialog}
            aria-label={community_channels_forum_edit_tags_for_aria({ name: postName })}
            onClick={(event) => event.stopPropagation()}
          >
            {body(false)}
          </PopoverContent>
        </>
      ) : (
        <PopoverPortal>
          <PopoverPositioner anchor={anchor ?? undefined} side="bottom" align="end" sideOffset={4}>
            <PopoverPopup
              ref={surfaceRef}
              tabIndex={-1}
              className="w-64 space-y-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-md outline-none"
              data-testid={tid.forumTagDialog}
              aria-label={community_channels_forum_edit_tags_for_aria({ name: postName })}
              onClick={(event) => event.stopPropagation()}
            >
              {body(false)}
            </PopoverPopup>
          </PopoverPositioner>
        </PopoverPortal>
      )}
    </Popover>
  )
}
