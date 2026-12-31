import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { MessageList } from "@/components/community/messages/list/message-list"
import { PageSharePopover } from "@/components/community/messages/media/page-share-popover"
import { PageShareToChatDialog } from "@/components/community/messages/media/page-share-to-chat-dialog"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import type { Msg } from "@/lib/community/models/message"

const SAMPLE_SERVERS: ForwardServerOption[] = [
  { id: "srv-alook", name: "Alook Studio", initial: "A", icon: null, writableCount: 2 },
  { id: "srv-design", name: "Design Club", initial: "D", icon: null, writableCount: 1 },
]

type TargetInput = Partial<ForwardTarget> & Pick<ForwardTarget, "id" | "kind" | "label" | "href">

function makeTarget(target: TargetInput): ForwardTarget {
  return { canWrite: true, activityAt: "2026-12-31T18:00:00.000Z", ...target }
}

const SAMPLE_DMS: ForwardTarget[] = [
  makeTarget({
    id: "dm-claire",
    kind: "dm",
    label: "Claire",
    subtitle: "@claire#1042",
    href: "/c/me/dm-claire",
    pinnedAt: "2026-12-31T12:00:00.000Z",
    userId: "user-claire",
    avatar: "C",
    visitedRank: 0,
  }),
  makeTarget({
    id: "grp-launch",
    kind: "group_dm",
    label: "Launch Crew",
    subtitle: "4 members",
    href: "/c/me/grp-launch",
    pinnedAt: "2026-12-31T11:30:00.000Z",
    memberCount: 4,
    memberPreviews: [
      { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 },
      { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0 },
    ],
    visitedRank: 2,
  }),
  makeTarget({
    id: "dm-maya",
    kind: "dm",
    label: "Maya",
    subtitle: "@maya#2208",
    href: "/c/me/dm-maya",
    userId: "user-maya",
    avatar: "M",
  }),
]

const SAMPLE_CHANNELS_BY_SERVER: Record<string, ForwardTarget[]> = {
  "srv-alook": [
    makeTarget({
      id: "ch-general",
      kind: "channel",
      label: "general",
      subtitle: "Alook Studio",
      href: "/c/channels/srv-alook/ch-general",
      serverId: "srv-alook",
      serverName: "Alook Studio",
      serverInitial: "A",
      categoryId: "cat-team",
      categoryName: "Team",
      categoryPosition: 0,
      position: 0,
      visitedRank: 1,
    }),
    makeTarget({
      id: "ch-announcements",
      kind: "channel",
      label: "announcements",
      subtitle: "Alook Studio",
      href: "/c/channels/srv-alook/ch-announcements",
      serverId: "srv-alook",
      serverName: "Alook Studio",
      serverInitial: "A",
      categoryId: "cat-team",
      categoryName: "Team",
      categoryPosition: 0,
      position: 1,
      canWrite: false,
      readOnlyReason: "Read-only",
    }),
  ],
  "srv-design": [
    makeTarget({
      id: "ch-critique",
      kind: "channel",
      label: "critique",
      subtitle: "Design Club",
      href: "/c/channels/srv-design/ch-critique",
      serverId: "srv-design",
      serverName: "Design Club",
      serverInitial: "D",
      categoryId: "cat-studio",
      categoryName: "Studio",
      categoryPosition: 0,
      position: 0,
    }),
  ],
}

const PICKER_PREVIEW = {
  quickPickTargets: [SAMPLE_DMS[0]!, SAMPLE_CHANNELS_BY_SERVER["srv-alook"]![0]!, SAMPLE_DMS[1]!],
  dmTargets: SAMPLE_DMS,
  servers: SAMPLE_SERVERS,
  channelsByServer: SAMPLE_CHANNELS_BY_SERVER,
}

const SAMPLE_PAGE: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-page-nocover",
  type: "page",
  title: "Q1 Launch Interactive Checklist",
}

const SAMPLE_DOC: AlookPageEmbed = {
  kind: "alook_page",
  id: "page-launch-brief",
  type: "docs",
  title: "Alook Page Share Flow Notes",
  excerpt: "Share any Alook Page directly into a DM, group chat, or channel with one click.",
}

const CHAT_MESSAGES: Msg[] = [
  {
    id: "ps-msg-1",
    type: "chat",
    seq: 1,
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "Sharing the launch checklist here — click the card to check off items together.",
    createdAt: "2026-12-31T10:15:00Z",
    pages: [SAMPLE_PAGE],
  },
  {
    id: "ps-msg-2",
    type: "chat",
    seq: 2,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content: "Also dropping the summary brief:",
    createdAt: "2026-12-31T10:18:00Z",
    pages: [SAMPLE_DOC],
  },
]

function DialogStory() {
  const [open, setOpen] = useState(true)
  return (
    <div className="min-h-dvh bg-background">
      <PageShareToChatDialog
        open={open}
        onOpenChange={setOpen}
        page={SAMPLE_PAGE}
        preview={{ ...PICKER_PREVIEW, initialSelectedId: "dm-claire" }}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/Page Share In Chat",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const SharePopoverOwner: Story = {
  render: () => (
    <div className="flex min-h-dvh w-full items-start justify-end bg-background p-6">
      <PageSharePopover
        pageId={SAMPLE_PAGE.id}
        page={SAMPLE_PAGE}
        preview={{ defaultOpen: true, publicAccess: true, shareUrl: "https://page.alook.ai/p/q1-launch-checklist" }}
      />
    </div>
  ),
}

export const SharePopoverViewerOnly: Story = {
  render: () => (
    <div className="flex min-h-dvh w-full items-start justify-end bg-background p-6">
      <PageSharePopover
        pageId={SAMPLE_PAGE.id}
        page={SAMPLE_PAGE}
        canManageShare={false}
        preview={{ defaultOpen: true, canManageShare: false, publicAccess: false }}
      />
    </div>
  ),
}

export const ShareToChatDialogLight: Story = {
  render: () => <DialogStory />,
}

export const ShareToChatDialogDark: Story = {
  globals: { theme: "dark" },
  render: () => <DialogStory />,
  play: async () => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
  },
}

export const SharedPageInMessageList: Story = {
  render: () => (
    <BusinessFixtures>
      <div className="mx-auto flex h-dvh w-full max-w-2xl flex-col overflow-hidden bg-background">
        <MessageList
          channelId="story-page-share-in-chat"
          channel="launch-crew"
          hero={<div className="h-2" />}
          messages={CHAT_MESSAGES}
          viewerUserId="demo-gus"
          historyStartKnown
          active
          onOpenThread={fn()}
        />
      </div>
    </BusinessFixtures>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByTestId(tid.openArtifactCard(SAMPLE_PAGE.id))
    await canvas.findByTestId(tid.openArtifactCard(SAMPLE_DOC.id))
    await waitFor(async () => {
      const rows = Array.from(canvasElement.querySelectorAll<HTMLElement>("[data-index]"))
      await expect(rows.length).toBeGreaterThanOrEqual(2)
      const rects = rows
        .map((row) => ({ index: Number(row.dataset.index), rect: row.getBoundingClientRect() }))
        .sort((a, b) => a.index - b.index)
      for (let i = 1; i < rects.length; i += 1) {
        await expect(rects[i]!.rect.top).toBeGreaterThanOrEqual(rects[i - 1]!.rect.bottom - 1)
      }
    })
  },
}
