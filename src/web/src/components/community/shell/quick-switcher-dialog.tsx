"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Bot, Calendar, Hash, MessageSquare, MessagesSquare, Search, Users } from "@/components/icons/lucide"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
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
  { id: "home:schedule", kind: "home", label: "Schedule", subtitle: "Home", href: "/c/me/schedule", keywords: "cron reminders timers" },
]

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

function QuickSwitcherIcon({ item }: { item: QuickSwitcherItem }) {
  if (item.id === "home:friends") return <Users className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  if (item.id === "home:bots") return <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  if (item.id === "home:schedule") return <Calendar className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  if (item.kind === "forum") return <MessagesSquare className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  if (item.kind === "dm" || item.kind === "group_dm") {
    return <MessageSquare className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
  return <Hash className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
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
  const results = useMemo(() => filterQuickSwitcherItems(items, query), [items, query])
  const clampedIndex = results.length === 0 ? 0 : Math.min(activeIndex, results.length - 1)

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    onSelect(item)
    onClose()
  }, [onClose, onSelect])

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        data-slot="quick-switcher-dialog"
        showCloseButton={false}
        className="gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">Quick Switcher</DialogTitle>
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <Input
            ref={inputRef}
            variant="frameless"
            autoFocus
            role="combobox"
            aria-label="Jump to server, channel, or conversation"
            aria-expanded="true"
            aria-controls="quick-switcher-listbox"
            aria-activedescendant={results[clampedIndex] ? `quick-switcher-opt-${results[clampedIndex]!.id}` : undefined}
            placeholder="Jump to server, channel, or DM…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === "ArrowDown") {
                event.preventDefault()
                setActiveIndex((prev) => (results.length === 0 ? 0 : (prev + 1) % results.length))
              } else if (event.key === "ArrowUp") {
                event.preventDefault()
                setActiveIndex((prev) => (results.length === 0 ? 0 : (prev - 1 + results.length) % results.length))
              } else if (event.key === "Enter") {
                const target = results[clampedIndex]
                if (!target) return
                event.preventDefault()
                handleSelect(target)
              }
            }}
            className="h-8 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:border-transparent focus-visible:ring-0"
          />
          <Kbd className="shrink-0">Esc</Kbd>
        </div>

        <ScrollArea className="max-h-80" viewportClassName="max-h-80">
          {results.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              No matching servers, channels, or conversations.
            </p>
          ) : (
            <ul
              id="quick-switcher-listbox"
              role="listbox"
              aria-label="Quick Switcher results"
              className="flex flex-col gap-0.5 p-2"
            >
              {results.map((item, index) => {
                const active = index === clampedIndex
                return (
                  <li
                    key={item.id}
                    id={`quick-switcher-opt-${item.id}`}
                    role="option"
                    aria-selected={active}
                  >
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => handleSelect(item)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
                        active ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-accent/60",
                      )}
                    >
                      <QuickSwitcherIcon item={item} />
                      <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                      {item.subtitle && (
                        <span className="max-w-40 shrink-0 truncate text-xs text-muted-foreground">
                          {item.subtitle}
                        </span>
                      )}
                      <span className="shrink-0 rounded border border-border/70 px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
                        {kindLabel(item.kind)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </ScrollArea>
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
