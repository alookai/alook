import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { useState } from "react"
import { AccountFixtures } from "../../preview/business-fixtures"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { CreateGroupDmDialog, GroupDmInviteDialog } from "@/components/community/channels/create-group-dm-dialog"
import { DmSidebar } from "@/components/community/channels/dm-sidebar"
import { ChannelPill } from "@/components/community/messages/inline-marks"
import type { DM, GroupDmMemberPreview } from "@/lib/community/models/people"

const SAMPLE_PREVIEWS: GroupDmMemberPreview[] = [
  { id: "u1", name: "Gus", avatar: "G", avatarVersion: 0, kind: "human" },
  { id: "u2", name: "Alli", avatar: "A", avatarVersion: 0, kind: "bot" },
  { id: "u3", name: "Cecilia", avatar: "C", avatarVersion: 0, kind: "human" },
  { id: "u4", name: "Maia", avatar: "M", avatarVersion: 0, kind: "bot" },
]

const SAMPLE_DMS: DM[] = [
  {
    id: "k7m3p9x2",
    userId: "",
    kind: "group_dm",
    name: "Launch Crew",
    discriminator: "",
    avatar: "L",
    avatarVersion: 0,
    creatorId: "u1",
    memberCount: 4,
    memberPreviews: SAMPLE_PREVIEWS,
    status: "offline",
    preview: "Alli: Ready for desktop + mobile QA",
    unread: true,
    lastUnreadSeq: 9,
  },
  {
    id: "dm-alice",
    userId: "u3",
    kind: "dm",
    name: "Cecilia",
    discriminator: "7971",
    avatar: "C",
    avatarVersion: 0,
    status: "online",
    preview: "Looks clean — let's merge once green.",
  },
]

const meta = {
  title: "Web/Business/Group DM",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const CollageAvatars: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-6">
      <GroupDmAvatar members={[]} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS.slice(0, 1)} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS.slice(0, 2)} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS} size={24} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS} size={56} />
    </div>
  ),
}

export const SidebarHeaderAndPill: Story = {
  render: () => (
    <div className="flex flex-wrap items-start gap-8">
      <div className="flex h-96 w-64 flex-col border border-border bg-sidebar">
        <DmSidebar
          dms={SAMPLE_DMS}
          activeDm="k7m3p9x2"
          onPickDm={fn()}
          onCreateGroupDm={fn()}
          onShowFriends={fn()}
          onShowMachines={fn()}
          onShowBots={fn()}
          onShowSchedule={fn()}
          onShowPrivacy={fn()}
        />
      </div>
      <div className="flex w-full max-w-lg flex-col gap-4">
        <div className="border border-border bg-background">
          <ChannelHeader
            channel="Launch Crew"
            leadingIcon={<GroupDmAvatar members={SAMPLE_PREVIEWS} size={24} />}
            badge={<span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">4 / 32</span>}
            rightPanel={null}
            onToggle={fn()}
            tools={{ threads: false, pinned: false, members: true }}
            allowFreeformRename
            renameTitle="Rename Group"
            onRename={fn()}
            onLeave={fn()}
            onDissolve={fn()}
            noServerDefaultNotif
            notifLevel="All Messages"
            onSetNotifLevel={fn()}
          />
        </div>
        <div className="flex flex-wrap gap-3">
          <ChannelPill state="ready" icon="group" onClick={fn()}>Launch Crew</ChannelPill>
          <ChannelPill state="ready" icon="group" seqSuffix={42} onClick={fn()}>Launch Crew</ChannelPill>
        </div>
      </div>
    </div>
  ),
}

function InteractiveGroupDmDialogs() {
  const [createOpen, setCreateOpen] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  return (
    <div className="flex flex-wrap gap-3">
      <button type="button" className="rounded-md border border-border px-3 py-1.5 text-sm" onClick={() => setCreateOpen(true)}>Open Create Dialog</button>
      <button type="button" className="rounded-md border border-border px-3 py-1.5 text-sm" onClick={() => setInviteOpen(true)}>Open Invite Dialog</button>
      <CreateGroupDmDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={fn()} />
      <GroupDmInviteDialog channelId="k7m3p9x2" open={inviteOpen} onOpenChange={setInviteOpen} existingMemberIds={new Set(["u1", "u2"])} currentMemberCount={4} />
    </div>
  )
}

export const InteractiveDialogs: Story = {
  render: () => <InteractiveGroupDmDialogs />,
}
