"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import {
  Bot,
  Calendar,
  Globe,
  Hash,
  MessageSquare,
  MessagesSquare,
  Monitor,
  Search,
  Users,
  X,
} from "@/components/icons/lucide"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Kbd } from "@/components/ui/kbd"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useQuickSwitcherShortcut } from "@/hooks/use-quick-switcher-shortcut"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import {
  useCanonicalServersById,
  useDmProjection,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { channelHref, dmHref, serverRootHref } from "@/lib/community/community-route"
import { cn } from "@/lib/utils"

export type QuickSwitcherItemKind = "home" | "server" | "channel" | "forum" | "dm" | "group_dm"

export type QuickSwitcherItem = {
  id: string
  kind: QuickSwitcherItemKind
  label: string
  subtitle?: string
  href: string
  keywords?: string
}

const HOME_ITEMS: readonly QuickSwitcherItem[] = [
  { id: "home:friends", kind: "home", label: "Friends", subtitle: "Home", href: "/c/me", keywords: "contacts people" },
  { id: "home:bots", kind: "home", label: "My Bots", subtitle: "Home", href: "/c/me/bots", keywords: "agents automation" },
  { id: "home:machines", kind: "home", label: "Machines", subtitle: "Home", href: "/c/me/machines", keywords: "devices connectors hosts" },
  { id: "home:schedule", kind: "home", label: "Schedule", subtitle: "Home", href: "/c/me/schedule", keywords: "cron reminders timers" },
]

type QuickSwitcherSectionKey = "channels" | "dms" | "servers" | "home"

const SECTION_ORDER: readonly QuickSwitcherSectionKey[] = ["channels", "dms", "servers", "home"]

const SECTION_LABELS: Record<QuickSwitcherSectionKey, string> = {
  channels: "Channels",
  dms: "Direct Messages",
  servers: "Servers",
  home: "Home",
}

function sectionForKind(kind: QuickSwitcherItemKind): QuickSwitcherSectionKey {
  if (kind === "channel" || kind === "forum") return "channels"
  if (kind === "dm" || kind === "group_dm") return "dms"
  if (kind === "server") return "servers"
  return "home"
}

export function filterQuickSwitcherItems(
  items: readonly QuickSwitcherItem[],
  rawQuery: string,
): QuickSwitcherItem[] {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return [...items].slice(0, 40)

  const scored: Array<{ item: QuickSwitcherItem; score: number }> = []
  for (const item of items) {
    const label = item.label.toLowerCase()
    const subtitle = (item.subtitle ?? "").toLowerCase()
    const keywords = (item.keywords ?? "").toLowerCase()
    let score = -1
    if (label === query) score = 100
    else if (label.startsWith(query)) score = 80
    else if (label.includes(query)) score = 60
    else if (subtitle.includes(query)) score = 40
    else if (keywords.includes(query)) score = 20
    if (score >= 0) scored.push({ item, score })
  }

  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label))
  return scored.slice(0, 40).map((entry) => entry.item)
}

function QuickSwitcherIcon({ item, active }: { item: QuickSwitcherItem; active: boolean }) {
  const iconClass = cn(
    "size-4 shrink-0 transition-colors",
    active ? "text-primary" : "text-muted-foreground",
  )
  let glyph = <Hash className={iconClass} aria-hidden="true" />
  if (item.id === "home:friends") glyph = <Users className={iconClass} aria-hidden="true" />
  else if (item.id === "home:bots") glyph = <Bot className={iconClass} aria-hidden="true" />
  else if (item.id === "home:machines") glyph = <Monitor className={iconClass} aria-hidden="true" />
  else if (item.id === "home:schedule") glyph = <Calendar className={iconClass} aria-hidden="true" />
  else if (item.kind === "server") glyph = <Globe className={iconClass} aria-hidden="true" />
  else if (item.kind === "forum") glyph = <MessagesSquare className={iconClass} aria-hidden="true" />
  else if (item.kind === "dm" || item.kind === "group_dm") {
    glyph = <MessageSquare className={iconClass} aria-hidden="true" />
  }

  return (
    <span
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-lg border transition-colors",
        active
          ? "border-primary/25 bg-primary/10"
          : "border-border/60 bg-muted/55",
      )}
    >
      {glyph}
    </span>
  )
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim()
  if (!trimmed) return <>{text}</>
  const idx = text.toLowerCase().indexOf(trimmed.toLowerCase())
  if (idx < 0) return <>{text}</>
  const before = text.slice(0, idx)
  const match = text.slice(idx, idx + trimmed.length)
  const after = text.slice(idx + trimmed.length)
  return (
    <>
      {before}
      <span className="font-semibold text-primary">{match}</span>
      {after}
    </>
  )
}

function kindLabel(kind: QuickSwitcherItemKind): string {
  if (kind === "home") return "Home"
  if (kind === "server") return "Server"
  if (kind === "forum") return "Forum"
  if (kind === "dm") return "DM"
  if (kind === "group_dm") return "Group"
  return "Channel"
}

export function QuickSwitcherPalette({
  items,
  onSelect,
  onClose,
}: {
  items: readonly QuickSwitcherItem[]
  onSelect: (item: QuickSwitcherItem) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const optionNodesRef = useRef(new Map<string, HTMLElement>())

  const filtered = useMemo(() => filterQuickSwitcherItems(items, query), [items, query])

  const { flatResults, sections } = useMemo(() => {
    const trimmed = query.trim()
    if (trimmed) {
      return {
        flatResults: filtered,
        sections: [{ key: "results" as const, label: null as string | null, items: filtered.map((item, index) => ({ item, index })) }],
      }
    }
    const buckets: Record<QuickSwitcherSectionKey, QuickSwitcherItem[]> = {
      channels: [],
      dms: [],
      servers: [],
      home: [],
    }
    for (const item of filtered) {
      buckets[sectionForKind(item.kind)].push(item)
    }
    const ordered: QuickSwitcherItem[] = []
    const builtSections: Array<{
      key: string
      label: string | null
      items: Array<{ item: QuickSwitcherItem; index: number }>
    }> = []
    for (const key of SECTION_ORDER) {
      const bucket = buckets[key]
      if (bucket.length === 0) continue
      const entries = bucket.map((item) => {
        const index = ordered.length
        ordered.push(item)
        return { item, index }
      })
      builtSections.push({ key, label: SECTION_LABELS[key], items: entries })
    }
    return { flatResults: ordered, sections: builtSections }
  }, [filtered, query])

  const clampedIndex = flatResults.length === 0 ? 0 : Math.min(activeIndex, flatResults.length - 1)

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    onSelect(item)
    onClose()
  }, [onClose, onSelect])

  const scrollOptionIntoView = useCallback((index: number) => {
    const target = flatResults[index]
    if (!target) return
    const node = optionNodesRef.current.get(target.id)
    node?.scrollIntoView?.({ block: "nearest" })
  }, [flatResults])

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        data-slot="quick-switcher-dialog"
        showCloseButton={false}
        overlayClassName="bg-black/25 backdrop-blur-xs dark:bg-black/50"
        className="top-[12vh] translate-y-0 gap-0 overflow-hidden rounded-2xl border border-border/80 bg-popover/95 p-0 shadow-2xl ring-1 ring-foreground/10 backdrop-blur-xl sm:top-[16vh] sm:max-w-140"
      >
        <DialogTitle className="sr-only">Quick Switcher</DialogTitle>
        <div className="flex h-14 items-center gap-3 border-b border-border/80 px-4">
          <Search className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            role="combobox"
            aria-label="Jump to server, channel, or conversation"
            aria-expanded="true"
            aria-controls="quick-switcher-listbox"
            aria-activedescendant={flatResults[clampedIndex] ? `quick-switcher-opt-${flatResults[clampedIndex]!.id}` : undefined}
            placeholder="Search channels, DMs, servers…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === "ArrowDown") {
                event.preventDefault()
                const next = flatResults.length === 0 ? 0 : (clampedIndex + 1) % flatResults.length
                setActiveIndex(next)
                scrollOptionIntoView(next)
              } else if (event.key === "ArrowUp") {
                event.preventDefault()
                const next = flatResults.length === 0 ? 0 : (clampedIndex - 1 + flatResults.length) % flatResults.length
                setActiveIndex(next)
                scrollOptionIntoView(next)
              } else if (event.key === "Enter") {
                const target = flatResults[clampedIndex]
                if (!target) return
                event.preventDefault()
                handleSelect(target)
              }
            }}
            className="h-10 min-w-0 flex-1 border-0 bg-transparent px-0 text-base text-foreground shadow-none outline-none placeholder:text-muted-foreground/60"
          />
          {query && (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-xs"
              tooltip="Clear search"
              onClick={() => {
                setQuery("")
                setActiveIndex(0)
                inputRef.current?.focus()
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </IconButton>
          )}
          <Kbd className="shrink-0">Esc</Kbd>
        </div>

        <ScrollArea className="max-h-[min(22rem,52vh)]" viewportClassName="max-h-[min(22rem,52vh)]">
          {flatResults.length === 0 ? (
            <div className="flex flex-col items-center gap-1 px-4 py-10 text-center">
              <p className="text-sm font-medium text-foreground">No matches</p>
              <p className="text-xs text-muted-foreground">
                No matching servers, channels, or conversations for “{query.trim()}”.
              </p>
            </div>
          ) : (
            <div
              id="quick-switcher-listbox"
              role="listbox"
              aria-label="Quick Switcher results"
              className="flex flex-col gap-2 p-2"
            >
              {sections.map((section) => (
                <div key={section.key} role="group" aria-label={section.label ?? "Results"} className="flex flex-col gap-0.5">
                  {section.label && (
                    <div className="px-2.5 pt-1.5 pb-1 text-xs font-medium tracking-wider text-muted-foreground uppercase">
                      {section.label}
                    </div>
                  )}
                  {section.items.map(({ item, index }) => {
                    const active = index === clampedIndex
                    return (
                      <div
                        key={item.id}
                        ref={(node) => {
                          if (node) optionNodesRef.current.set(item.id, node)
                          else optionNodesRef.current.delete(item.id)
                        }}
                        id={`quick-switcher-opt-${item.id}`}
                        role="option"
                        aria-selected={active}
                      >
                        <button
                          type="button"
                          onMouseEnter={() => setActiveIndex(index)}
                          onClick={() => handleSelect(item)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm transition-colors",
                            active
                              ? "bg-accent text-foreground shadow-2xs ring-1 ring-border/70"
                              : "text-foreground/90 hover:bg-accent/55",
                          )}
                        >
                          <QuickSwitcherIcon item={item} active={active} />
                          <span className="min-w-0 flex-1 truncate font-medium">
                            <HighlightMatch text={item.label} query={query} />
                          </span>
                          {item.subtitle && (
                            <span className="max-w-44 shrink-0 truncate text-xs text-muted-foreground">
                              {item.subtitle}
                            </span>
                          )}
                          {active ? (
                            <Kbd className="shrink-0">↵</Kbd>
                          ) : (
                            <span className="shrink-0 rounded-md border border-border/60 px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
                              {kindLabel(item.kind)}
                            </span>
                          )}
                        </button>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          )}
        </ScrollArea>

        <div className="flex items-center justify-between gap-3 border-t border-border/70 bg-muted/35 px-4 py-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>↵</Kbd>
              <span>Open</span>
            </span>
          </div>
          <span className="font-mono tabular-nums">
            {flatResults.length} {flatResults.length === 1 ? "result" : "results"}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ConnectedQuickSwitcher({ onClose }: { onClose: () => void }) {
  const router = useRouter()
  const servers = useCanonicalServersById()
  const dms = useDmProjection({ includePresence: false })
  const registry = useOptionalCommunityDbRegistry()

  const items = useMemo<QuickSwitcherItem[]>(() => {
    const out: QuickSwitcherItem[] = [...HOME_ITEMS]

    for (const dm of dms ?? []) {
      out.push({
        id: `dm:${dm.id}`,
        kind: dm.kind === "group_dm" ? "group_dm" : "dm",
        label: dm.name,
        subtitle: dm.kind === "group_dm" ? "Group chat" : "Direct Messages",
        href: dmHref(dm.id),
        keywords: dm.discriminator ? `${dm.name}#${dm.discriminator}` : undefined,
      })
    }

    for (const server of servers.values()) {
      out.push({
        id: `server:${server.id}`,
        kind: "server",
        label: server.name,
        subtitle: server.discriminator ? `#${server.discriminator}` : undefined,
        href: serverRootHref(server.id),
      })
    }

    if (registry) {
      for (const channel of registry.collections.channels.values()) {
        if (!channel.serverId || !channel.name || (channel.type !== "text" && channel.type !== "forum")) continue
        const server = servers.get(channel.serverId)
        out.push({
          id: `ch:${channel.id}`,
          kind: channel.type === "forum" ? "forum" : "channel",
          label: channel.name,
          subtitle: server?.name,
          href: channelHref(channel.serverId, channel.id),
        })
      }
    }

    return out
  }, [dms, registry, servers])

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    router.push(item.href)
  }, [router])

  return <QuickSwitcherPalette items={items} onSelect={handleSelect} onClose={onClose} />
}

export function QuickSwitcherDialog() {
  const preview = useCommunityPreviewNavigation()
  const [open, setOpen] = useState(false)
  const toggleOpen = useCallback(() => setOpen((prev) => !prev), [])
  useQuickSwitcherShortcut(!preview, toggleOpen)

  if (preview || !open) return null
  return <ConnectedQuickSwitcher onClose={() => setOpen(false)} />
}
