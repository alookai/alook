import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { ShareInTargetPickerDialog } from "@/components/community/shell/share-in-target-picker-dialog"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import type { PreparedShareInItem } from "@/hooks/community/use-mobile-share-in"
import type { ShareInBatch } from "@/lib/community/share-in/mobile-share-in"

const PHOTO_ONE_SVG = encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240' viewBox='0 0 240 240'>"
  + "<defs><linearGradient id='g1' x1='0' y1='0' x2='1' y2='1'>"
  + "<stop offset='0%' stop-color='#38bdf8'/><stop offset='100%' stop-color='#6366f1'/>"
  + "</linearGradient></defs>"
  + "<rect width='240' height='240' fill='url(#g1)'/>"
  + "<circle cx='172' cy='68' r='26' fill='#fde68a'/>"
  + "<path d='M0 176 L78 112 L144 162 L192 126 L240 176 L240 240 L0 240 Z' fill='#1e293b' fill-opacity='0.55'/>"
  + "</svg>",
)

const PHOTO_TWO_SVG = encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240' viewBox='0 0 240 240'>"
  + "<defs><linearGradient id='g2' x1='0' y1='0' x2='1' y2='1'>"
  + "<stop offset='0%' stop-color='#fb7185'/><stop offset='100%' stop-color='#f59e0b'/>"
  + "</linearGradient></defs>"
  + "<rect width='240' height='240' fill='url(#g2)'/>"
  + "<circle cx='120' cy='102' r='42' fill='#fff7ed' fill-opacity='0.88'/>"
  + "<rect x='48' y='162' width='144' height='24' rx='12' fill='#7c2d12' fill-opacity='0.35'/>"
  + "</svg>",
)

const SAMPLE_SERVERS: ForwardServerOption[] = [
  { id: "srv-acme", name: "Acme HQ", initial: "A", icon: null, writableCount: 2 },
  { id: "srv-design", name: "Design Studio", initial: "D", icon: null, writableCount: 1 },
]

const SAMPLE_DMS: ForwardTarget[] = [
  {
    id: "dm-claire",
    kind: "dm",
    label: "Claire",
    subtitle: "@claire#1042",
    href: "/c/me/dm-claire",
    pinnedAt: "2026-12-28T12:00:00.000Z",
    canWrite: true,
    userId: "user-claire",
    avatar: "C",
    activityAt: "2026-12-28T14:20:00.000Z",
    visitedRank: 0,
  },
  {
    id: "grp-launch",
    kind: "group_dm",
    label: "Launch Crew",
    subtitle: "4 members",
    href: "/c/me/grp-launch",
    pinnedAt: "2026-12-28T11:30:00.000Z",
    canWrite: true,
    memberCount: 4,
    memberPreviews: [
      { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 },
      { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0 },
    ],
    activityAt: "2026-12-28T13:50:00.000Z",
    visitedRank: 2,
  },
  {
    id: "dm-maya",
    kind: "dm",
    label: "Maya",
    subtitle: "@maya#2208",
    href: "/c/me/dm-maya",
    canWrite: true,
    userId: "user-maya",
    avatar: "M",
    activityAt: "2026-12-28T13:10:00.000Z",
  },
]

const SAMPLE_CHANNELS_BY_SERVER: Record<string, ForwardTarget[]> = {
  "srv-acme": [
    {
      id: "ch-general",
      kind: "channel",
      label: "general",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-general",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      canWrite: true,
      activityAt: "2026-12-28T14:15:00.000Z",
      visitedRank: 1,
    },
    {
      id: "ch-announcements",
      kind: "channel",
      label: "announcements",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-announcements",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 1,
      canWrite: false,
      readOnlyReason: "Read-only",
      activityAt: "2026-12-28T10:00:00.000Z",
    },
    {
      id: "ch-design-ops",
      kind: "channel",
      label: "design-ops",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-design-ops",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-private",
      categoryName: "Private",
      categoryPosition: 1,
      position: 0,
      isPrivate: true,
      canWrite: true,
      activityAt: "2026-12-28T13:30:00.000Z",
      visitedRank: 3,
    },
  ],
  "srv-design": [
    {
      id: "ch-critique",
      kind: "channel",
      label: "critique",
      subtitle: "Design Studio",
      href: "/c/channels/srv-design/ch-critique",
      serverId: "srv-design",
      serverName: "Design Studio",
      serverInitial: "D",
      categoryId: "cat-design",
      categoryName: "Studio",
      categoryPosition: 0,
      position: 0,
      canWrite: true,
      activityAt: "2026-12-28T12:00:00.000Z",
    },
  ],
}

const SAMPLE_QUICK_PICKS: ForwardTarget[] = [
  SAMPLE_DMS[0]!,
  SAMPLE_CHANNELS_BY_SERVER["srv-acme"]![0]!,
  SAMPLE_DMS[1]!,
  SAMPLE_CHANNELS_BY_SERVER["srv-acme"]![2]!,
]

const PHOTO_BATCH: ShareInBatch = {
  batchId: "123e4567-e89b-42d3-a456-426614174001",
  receivedAtMs: 1_766_900_000_000,
  files: [
    { fileId: "photo-1", name: "sunset-ridge.jpg", mime: "image/jpeg", bytes: 1_450_000, width: 1200, height: 900 },
    { fileId: "photo-2", name: "studio-sketch.png", mime: "image/png", bytes: 820_000, width: 1080, height: 1080 },
  ],
}

const PHOTO_ITEMS: PreparedShareInItem[] = [
  {
    meta: PHOTO_BATCH.files[0]!,
    file: null,
    thumbnailUrl: `data:image/svg+xml;utf8,${PHOTO_ONE_SVG}`,
    thumbnailBlob: null,
    width: 1200,
    height: 900,
    preparing: false,
    failed: false,
  },
  {
    meta: PHOTO_BATCH.files[1]!,
    file: null,
    thumbnailUrl: `data:image/svg+xml;utf8,${PHOTO_TWO_SVG}`,
    thumbnailBlob: null,
    width: 1080,
    height: 1080,
    preparing: false,
    failed: false,
  },
]

const LINK_AND_FILE_BATCH: ShareInBatch = {
  batchId: "123e4567-e89b-42d3-a456-426614174002",
  receivedAtMs: 1_766_900_000_000,
  url: "https://alook.ai/changelog/mobile-share-in",
  files: [
    { fileId: "doc-1", name: "Q4-release-notes.pdf", mime: "application/pdf", bytes: 2_516_582 },
  ],
}

const MIXED_BATCH: ShareInBatch = {
  batchId: "123e4567-e89b-42d3-a456-426614174003",
  receivedAtMs: 1_766_900_000_000,
  url: "https://alook.ai/changelog/mobile-share-in",
  files: [
    PHOTO_BATCH.files[0]!,
    { fileId: "doc-1", name: "Q4-release-notes.pdf", mime: "application/pdf", bytes: 2_516_582 },
  ],
}

const MIXED_ITEMS: PreparedShareInItem[] = [
  PHOTO_ITEMS[0]!,
  {
    meta: MIXED_BATCH.files[1]!,
    file: null,
    thumbnailUrl: null,
    thumbnailBlob: null,
    preparing: false,
    failed: false,
  },
]

const AUTHOR = { id: "user-viewer", name: "Alex", avatar: "A" }

const meta: Meta<typeof ShareInTargetPickerDialog> = {
  title: "Web/Business/Share In Target Picker",
  component: ShareInTargetPickerDialog,
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof ShareInTargetPickerDialog>

export const MobileMultiPhoto: Story = {
  render: function RenderMobileMultiPhoto() {
    const [open, setOpen] = useState(true)
    return (
      <div className="min-h-dvh bg-background">
        <ShareInTargetPickerDialog
          open={open}
          batch={PHOTO_BATCH}
          author={AUTHOR}
          onComplete={async () => setOpen(false)}
          onDiscard={async () => setOpen(false)}
          preview={{
            quickPickTargets: SAMPLE_QUICK_PICKS,
            dmTargets: SAMPLE_DMS,
            servers: SAMPLE_SERVERS,
            channelsByServer: SAMPLE_CHANNELS_BY_SERVER,
            items: PHOTO_ITEMS,
            initialSelectedId: "dm-claire",
          }}
        />
      </div>
    )
  },
}

export const MobileMixedPayload: Story = {
  render: function RenderMobileMixedPayload() {
    const [open, setOpen] = useState(true)
    return (
      <div className="min-h-dvh bg-background">
        <ShareInTargetPickerDialog
          open={open}
          batch={MIXED_BATCH}
          author={AUTHOR}
          onComplete={async () => setOpen(false)}
          onDiscard={async () => setOpen(false)}
          preview={{
            quickPickTargets: SAMPLE_QUICK_PICKS,
            dmTargets: SAMPLE_DMS,
            servers: SAMPLE_SERVERS,
            channelsByServer: SAMPLE_CHANNELS_BY_SERVER,
            items: MIXED_ITEMS,
            initialSelectedId: "dm-claire",
          }}
        />
      </div>
    )
  },
}

export const DesktopLinkAndFile: Story = {
  render: function RenderDesktopLinkAndFile() {
    const [open, setOpen] = useState(true)
    return (
      <div className="min-h-dvh bg-background">
        <ShareInTargetPickerDialog
          open={open}
          batch={LINK_AND_FILE_BATCH}
          author={AUTHOR}
          onComplete={async () => setOpen(false)}
          onDiscard={async () => setOpen(false)}
          preview={{
            quickPickTargets: SAMPLE_QUICK_PICKS,
            dmTargets: SAMPLE_DMS,
            servers: SAMPLE_SERVERS,
            channelsByServer: SAMPLE_CHANNELS_BY_SERVER,
            initialScope: "srv-acme",
            initialSelectedId: "ch-general",
            initialNote: "Sharing the latest build notes",
          }}
        />
      </div>
    )
  },
}
