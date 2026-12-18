"use client"

import { useEffect, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Fixtures } from "@/app/brand-visual/app-components"
import { DesktopTabBar } from "@/components/community/shell/desktop-tabs/desktop-tab-bar"
import { DesktopChatPane } from "@/components/community/shell/desktop-tabs/desktop-chat-pane"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { CodeBlockSheet } from "@/components/community/messages/media/code-block-sheet"
import { useOpenDesktopPane, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { Button } from "@/components/ui/button"
import { FileText, Hash, MessagesSquare, Code2Icon, FileSpreadsheet } from "@/components/icons/lucide"
import type { DesktopChromeSnapshot, DesktopWindowActions } from "@/lib/desktop-chrome/types"
import type { DesktopTabViewItem } from "@/components/community/shell/desktop-tabs/desktop-tab-item"

const noopWindowActions: DesktopWindowActions = {
  minimize: async () => {},
  toggleMaximize: async () => {},
  close: async () => {},
  reportMaximizeButtonRect: () => {},
}

const desktopChrome: DesktopChromeSnapshot = {
  chromeMode: "integrated-left-controls",
  insets: { left: 78, right: 0, height: 38 },
  isFullscreen: false,
  isMaximized: false,
  isWindowFocused: true,
  supportsSnapHover: false,
  maximizeButtonState: "idle",
}

const mobileChrome: DesktopChromeSnapshot = {
  ...desktopChrome,
  chromeMode: "none",
  insets: { left: 0, right: 0, height: 0 },
}

const sampleTabs: DesktopTabViewItem[] = [
  { id: "slot_1", routeKey: "/c/channels/s1/c1", kind: "channel", title: "design-crit", subtitle: "Alook Studio", pinned: true, active: false, badge: { unread: false, mentionCount: 0 } },
  { id: "slot_2", routeKey: "/c/channels/s1/c2", kind: "channel", title: "release-prep", subtitle: "Alook Studio", pinned: false, active: true, badge: { unread: false, mentionCount: 0 } },
  { id: "slot_3", routeKey: "/c/me/dm1", kind: "dm", dmKind: "dm", title: "Maya Chen", pinned: false, active: false, badge: { unread: true, mentionCount: 2 }, avatarName: "Maya Chen", avatarSeed: "maya" },
  { id: "slot_4", routeKey: "/c/me/threads/w1", kind: "work", title: "Audit side-panel perf", pinned: false, active: false, badge: { unread: false, mentionCount: 0, workStatus: "running" }, workRuntime: "codex" },
]

const SAMPLES: DesktopPaneContent[] = [
  {
    key: "page:spec-doc",
    title: "Release Checklist",
    icon: "doc",
    body: close => (
      <CommunitySheet embedded open onOpenChange={v => { if (!v) close() }} title="Release Checklist" description="Alook Doc">
        <div className="space-y-3 text-sm leading-relaxed text-foreground">
          <h1 className="text-xl font-semibold tracking-tight">Release Checklist</h1>
          <p>Keep chat on the left and independent content resources on the right inside a frameless rounded surface with rounded hover-to-close tabs.</p>
          <p className="text-muted-foreground">Each top-level desktop tab maintains its own independent side panel across channel switches.</p>
        </div>
      </CommunitySheet>
    ),
  },
  {
    key: "block:snippet-1",
    title: "desktop-pane-context.tsx",
    icon: "code",
    body: close => (
      <CodeBlockSheet open onOpenChange={v => { if (!v) close() }} language="tsx" code={"export function defaultPaneWidth(w: number) {\n  return Math.max(360, Math.min(Math.round(w * 0.44), 640, maxPaneWidth(w)))\n}"} />
    ),
  },
  {
    key: "block:table-1",
    title: "Latency Budget Matrix",
    icon: "table",
    body: close => (
      <CommunitySheet embedded open onOpenChange={v => { if (!v) close() }} title="Latency Budget Matrix">
        <div className="rounded-md border border-border/60 bg-card p-3 text-sm">All desktop conversation surfaces stay within frame-time budgets.</div>
      </CommunitySheet>
    ),
  },
]

function SamplePanelButtons({ initialOpen }: { initialOpen?: boolean }) {
  const openPane = useOpenDesktopPane()

  useEffect(() => {
    if (!initialOpen || !openPane) return
    openPane(SAMPLES[0]!)
    openPane(SAMPLES[1]!)
  }, [initialOpen, openPane])

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
          <Hash className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">release-prep</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" aria-label="Spec Doc" onClick={() => openPane?.(SAMPLES[0]!)}><FileText className="size-3.5" /><span className="hidden sm:inline">Spec Doc</span></Button>
          <Button size="sm" variant="ghost" aria-label="Code" onClick={() => openPane?.(SAMPLES[1]!)}><Code2Icon className="size-3.5" /><span className="hidden sm:inline">Code</span></Button>
          <Button size="sm" variant="ghost" aria-label="Table" onClick={() => openPane?.(SAMPLES[2]!)}><FileSpreadsheet className="size-3.5" /><span className="hidden sm:inline">Table</span></Button>
        </div>
      </div>
      <div className="flex-1 space-y-3 overflow-y-auto p-3 text-sm sm:p-4">
        <div className="rounded-lg border border-border/60 bg-card p-3">
          <div className="font-medium text-foreground">Maya Chen <span className="ml-2 text-xs font-normal text-muted-foreground">13:10</span></div>
          <p className="mt-1 text-muted-foreground">Shared the updated release checklist notes. Open the doc or code snippet beside chat.</p>
        </div>
        <div className="rounded-lg border border-border/60 bg-card p-3">
          <div className="font-medium text-foreground">Alex Rivera <span className="ml-2 text-xs font-normal text-muted-foreground">13:14</span></div>
          <p className="mt-1 text-muted-foreground">Looks clean — verify there is only one close button and distinct icons per resource type.</p>
        </div>
      </div>
    </div>
  )
}

function DesktopHomeShell({ homeActive, openSidePane, mobile }: { homeActive?: boolean; openSidePane?: boolean; mobile?: boolean }) {
  const [activeId, setActiveId] = useState(homeActive ? "home" : "slot_2")
  const isHome = activeId === "home"
  const tabs = sampleTabs.map(t => ({ ...t, active: !isHome && t.id === activeId }))
  return (
    <Fixtures>
      <div className="flex h-screen w-full flex-col overflow-hidden bg-(--app-frame) text-foreground">
      <DesktopTabBar
        inlinePreview
        chrome={mobile ? mobileChrome : desktopChrome}
        tabs={tabs}
        canReopenClosed
        canOpenNewTab
        windowActions={noopWindowActions}
        onSelectHome={() => setActiveId("home")}
        onSelectTab={setActiveId}
        onCloseTab={() => {}}
        onNewTab={() => {}}
        onTogglePin={() => {}}
        onCloseOtherTabs={() => {}}
        onCloseTabsToRight={() => {}}
        onReopenClosedTab={() => {}}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!mobile && isHome && (
          <aside className="flex w-56 shrink-0 flex-col border-r border-border/50 bg-sidebar p-3 text-sm">
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Alook Studio</div>
            <div className="space-y-1">
              {["design-crit", "release-prep", "qa-screenshots"].map(ch => (
                <div key={ch} className={`flex items-center gap-2 rounded-md px-2 py-1.5 ${ch === "release-prep" ? "bg-accent font-medium text-foreground" : "text-muted-foreground"}`}>
                  <Hash className="size-3.5" />{ch}
                </div>
              ))}
            </div>
            <div className="mt-auto flex items-center gap-2 rounded-md border border-border/50 bg-card px-2.5 py-2 text-xs text-muted-foreground">
              <MessagesSquare className="size-3.5 text-primary" />2 active threads
            </div>
          </aside>
        )}
        <main id="community-main-content" className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
          {mobile ? <SamplePanelButtons /> : (
            <DesktopChatPane slotId={isHome ? undefined : `["acc","${activeId}"]`} active>
              <SamplePanelButtons initialOpen={openSidePane} />
            </DesktopChatPane>
          )}
        </main>
      </div>
      </div>
    </Fixtures>
  )
}

const meta = {
  title: "Web/Business/Desktop Home",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
} satisfies Meta

export default meta

export const HomeAndTabs: StoryObj<typeof meta> = { render: () => <DesktopHomeShell homeActive /> }
export const FocusedChatWithSidePane: StoryObj<typeof meta> = { render: () => <DesktopHomeShell openSidePane /> }
export const MobileNoTabLeakage: StoryObj<typeof meta> = { render: () => <DesktopHomeShell mobile /> }
