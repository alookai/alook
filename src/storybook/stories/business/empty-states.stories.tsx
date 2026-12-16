import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { Hash, Plus, UserPlus, WifiOff } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/community/empty-state"
import { EntityIcon } from "@/components/community/entity-icon"
import { BotTriggerProviderChooser } from "@/components/community/bots/bot-trigger-provider-chooser"
import { BotMachineField } from "@/components/community/bots/bot-machine-field"
import { BotRuntimeFields } from "@/components/community/bots/bot-runtime-fields"
import { BotPiiList } from "@/components/community/bots/bot-pii-list"
import { BotPiiPanel, BotPiiWorkspace } from "@/components/community/bots/bot-pii-panel"
import { BotPiiPlayground } from "@/components/community/bots/bot-pii-playground"
import { ForumView } from "@/components/community/channels/forum/forum-view"
import { ChannelSidebar } from "@/components/community/channels/sidebar/channel-sidebar"
import { useChannelTree } from "@/components/community/channels/sidebar/use-channel-tree"
import { MachineCard } from "@/components/community/machines/machine-card"
import { PeoplePickerBody, PeoplePickerHeader } from "@/components/community/people-picker"
import { ScheduleWorkspace } from "@/components/community/schedule/schedule-workspace"
import type { ScheduleActor } from "@/components/community/schedule/schedule-types"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { AccountFixtures } from "../../preview/business-fixtures"

const ANCHOR_DATE = new Date(2026, 10, 25)
const SCHEDULE_BOTS: ScheduleActor[] = [
  { id: "bot-alli", name: "Alli", handle: "@Alli#6011", kind: "bot" },
  { id: "bot-elwira", name: "Elwira", handle: "@Elwira#8700", kind: "bot" },
]
const PRIVATE_CHANNEL_SOLO_MESSAGE =
  "Only you are in this private channel — add members or bots to start chatting."
const OFFLINE_MACHINES: MachineSummary[] = [
  {
    id: "m-offline-1",
    hostname: "studio-macbook",
    displayName: "Studio MacBook",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.0.0",
    daemonVersion: "0.1.97",
    lastSeenAt: "2026-12-16T02:00:00.000Z",
    status: "offline",
    availableRuntimes: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-16T02:00:00.000Z",
  },
]

function EmptyStatesShowcase() {
  return (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 sm:grid-cols-2">
        <div className="flex min-h-72 flex-col rounded-xl border border-border bg-card/30 p-4">
          <EmptyState
            icon={Hash}
            label="No channels yet"
            description="Create your first channel to start organizing conversations."
            action={
              <Button type="button" size="sm" className="min-h-11 gap-1.5 sm:min-h-9" onClick={fn()}>
                <Plus aria-hidden="true" className="size-4" />
                Create channel
              </Button>
            }
          />
        </div>
        <div className="flex min-h-72 flex-col rounded-xl border border-border bg-card/30 p-4">
          <EmptyState
            compact
            icon={Hash}
            label="No channels yet"
            description="Compact empty state for sidebars and sheets."
            action={
              <Button type="button" variant="outline" size="sm" className="min-h-11 gap-1.5 sm:min-h-9" onClick={fn()}>
                <Plus aria-hidden="true" className="size-4" />
                Create channel
              </Button>
            }
          />
        </div>
      </div>
    </div>
  )
}

function SidebarEmptyExample({
  isAdmin,
  withEmptyCategory,
}: {
  isAdmin: boolean
  withEmptyCategory: boolean
}) {
  const tree = useChannelTree(
    withEmptyCategory
      ? [{ id: "cat-eng", name: "Engineering", private: false, channels: [] }]
      : [],
  )
  return (
    <div className="flex h-112 w-full max-w-72 flex-col overflow-hidden rounded-xl border border-border bg-sidebar">
      <ChannelSidebar
        tree={tree}
        serverName={withEmptyCategory ? "Product HQ" : "New Server"}
        serverId="srv-demo"
        activeChannel=""
        setActiveChannel={fn()}
        isAdmin={isAdmin}
        onCreateChannel={isAdmin ? async () => "ch-new" : undefined}
        onCreateCategory={isAdmin ? fn() : undefined}
      />
    </div>
  )
}

function PrivacyZeroRulesExample() {
  const [text, setText] = useState("")
  return (
    <div className="min-h-screen bg-background">
      <BotPiiPanel
        bots={[{ id: "bot-alli", name: "Alli" }]}
        selectedId="bot-alli"
        onSelect={fn()}
      >
        <h2 className="sr-only">Filter workspace</h2>
        <BotPiiWorkspace
          action={
            <Button type="button" size="sm" onClick={fn()}>
              <Plus aria-hidden="true" className="size-4" />
              Add filter with bot
            </Button>
          }
          playground={
            <BotPiiPlayground
              value={text}
              onValueChange={setText}
              pending={false}
              onRun={fn()}
            />
          }
        >
          <BotPiiList
            botName="Alli"
            plugins={[]}
            pending={false}
            onStartPreset={fn()}
            onSetEnabled={fn()}
            onDelete={async () => true}
          />
        </BotPiiWorkspace>
      </BotPiiPanel>
    </div>
  )
}

const meta = {
  title: "Web/Business/Empty states",
  component: EmptyStatesShowcase,
  tags: ["autodocs", "ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Contextual micro-onboarding and catalog-as-empty-state surfaces across community views, triggers, schedules, privacy filters, forums, sidebars, bot setup, and machine cards.",
      },
    },
  },
} satisfies Meta<typeof EmptyStatesShowcase>

export default meta
type Story = StoryObj<typeof meta>

export const SharedPrimitive: Story = {}

export const BotTriggersCatalog: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 sm:grid-cols-2">
        <div className="rounded-xl border border-border bg-card p-6">
          <BotTriggerProviderChooser
            category="webhook"
            canGoBack={false}
            onSelect={fn()}
            onCancel={fn()}
          />
        </div>
        <div className="rounded-xl border border-border bg-card p-6">
          <BotTriggerProviderChooser
            category="im"
            canGoBack={false}
            onSelect={fn()}
            onCancel={fn()}
          />
        </div>
      </div>
    </div>
  ),
}

export const PrivateChannelSoloGuidance: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 sm:grid-cols-2">
        <div className="flex flex-col justify-end rounded-xl border border-border bg-background p-6">
          <div className="flex flex-col gap-2 py-4">
            <div data-slot="message-list-hero-icon" className="mt-4 mb-2 grid size-12 place-items-center rounded-full bg-muted/60">
              <EntityIcon kind="text" className="text-xl text-muted-foreground" />
            </div>
            <h2 className="text-2xl leading-tight font-semibold">launch-notes</h2>
            <p className="mt-1 text-sm text-muted-foreground">{PRIVATE_CHANNEL_SOLO_MESSAGE}</p>
            <div className="mt-4">
              <Button type="button" variant="outline" size="sm" className="min-h-11 gap-1.5 sm:min-h-9" onClick={fn()}>
                <UserPlus aria-hidden="true" className="size-4" />
                Add members
              </Button>
            </div>
          </div>
        </div>
        <div className="flex flex-col justify-end rounded-xl border border-border bg-background p-6">
          <div className="flex flex-col gap-2 py-4">
            <div data-slot="message-list-hero-icon" className="mt-4 mb-2 grid size-12 place-items-center rounded-full bg-muted/60">
              <EntityIcon kind="text" className="text-xl text-muted-foreground" />
            </div>
            <h2 className="text-2xl leading-tight font-semibold">launch-notes</h2>
            <p className="mt-1 text-sm text-muted-foreground">{PRIVATE_CHANNEL_SOLO_MESSAGE}</p>
          </div>
        </div>
      </div>
    </div>
  ),
}

export const AddMembersZeroEligible: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 sm:grid-cols-2">
        <section aria-label="Inviter dialog" className="flex min-h-96 flex-col overflow-hidden rounded-xl border border-border bg-card">
          <PeoplePickerHeader
            title="Add members to /launch-notes"
            subtitle="Added members can see and post here."
          />
          <div className="flex flex-1 flex-col px-4 pb-4">
            <PeoplePickerBody
              state="empty"
              loading={null}
              errorMessage="Couldn't load people."
              emptyMessage="Everyone is already here."
              emptyDescription="Invite teammates or add a bot to this server first, then bring them into this channel."
              emptyAction={
                <Button type="button" variant="outline" size="sm" className="min-h-11 gap-1.5 sm:min-h-9" onClick={fn()}>
                  <UserPlus aria-hidden="true" className="size-4" />
                  Invite to server
                </Button>
              }
              retrying={false}
              onRetry={fn()}
            />
          </div>
        </section>
        <section aria-label="Non-inviter dialog" className="flex min-h-96 flex-col overflow-hidden rounded-xl border border-border bg-card">
          <PeoplePickerHeader
            title="Add members to /launch-notes"
            subtitle="Non-inviter view without server invite button."
          />
          <div className="flex flex-1 flex-col px-4 pb-4">
            <PeoplePickerBody
              state="empty"
              loading={null}
              errorMessage="Couldn't load people."
              emptyMessage="Everyone is already here."
              emptyDescription="All members of this server are already in this channel."
              retrying={false}
              onRetry={fn()}
            />
          </div>
        </section>
      </div>
    </div>
  ),
}

export const ScheduleWeekCatalog: Story = {
  render: () => (
    <div className="flex h-screen flex-col bg-background">
      <ScheduleWorkspace
        view="week"
        onViewChange={fn()}
        anchorDate={ANCHOR_DATE}
        onAnchorDateChange={fn()}
        selectedBotId={null}
        onSelectedBotIdChange={fn()}
        bots={SCHEDULE_BOTS}
        occurrences={[]}
        onAskBot={fn()}
        onOpenBots={fn()}
      />
    </div>
  ),
}

export const ScheduleAgendaZeroBots: Story = {
  render: () => (
    <div className="flex h-screen flex-col bg-background">
      <ScheduleWorkspace
        view="agenda"
        onViewChange={fn()}
        anchorDate={ANCHOR_DATE}
        onAnchorDateChange={fn()}
        selectedBotId={null}
        onSelectedBotIdChange={fn()}
        bots={[]}
        botsLoading={false}
        occurrences={[]}
        onOpenBots={fn()}
      />
    </div>
  ),
}

export const PrivacyZeroRules: Story = {
  render: () => <PrivacyZeroRulesExample />,
}

export const PrivacyOfflineBanner: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6">
        <BotPiiList
          botName="Alli"
          plugins={[]}
          pending={false}
          unavailable="This machine is offline. Reconnect to manage filters."
          machineOffline
          reconnectAction={
            <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 sm:min-h-8" onClick={fn()}>
              Reconnect machine
            </Button>
          }
          onStartPreset={fn()}
          onSetEnabled={fn()}
          onDelete={async () => true}
        />
      </div>
    </div>
  ),
}

export const ForumEmptyWriter: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex h-112 max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-background">
        <ForumView
          forumChannelId="forum-writer"
          members={[]}
          posts={[]}
          tag="All"
          tagsKnown
          availableTags={[]}
          onTagChange={fn()}
          onOpenPost={fn()}
        />
      </div>
    </div>
  ),
}

export const ForumEmptyReadOnly: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex h-112 max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-background">
        <ForumView
          forumChannelId="forum-readonly"
          members={[]}
          posts={[]}
          tag="All"
          readOnly
          tagsKnown
          availableTags={[]}
          onTagChange={fn()}
          onOpenPost={fn()}
        />
      </div>
    </div>
  ),
}

export const ForumFilteredEmpty: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex h-112 max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-background">
        <ForumView
          forumChannelId="forum-filtered"
          members={[]}
          posts={[]}
          tag="release"
          tagsKnown
          availableTags={["release", "design"]}
          onTagChange={fn()}
          onOpenPost={fn()}
        />
      </div>
    </div>
  ),
}

export const ServerLandingEmpty: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 sm:grid-cols-2">
        <div className="flex min-h-64 flex-col rounded-xl border border-border bg-card/30 p-4">
          <EmptyState
            icon={Hash}
            label="No channels yet"
            description="Create your first channel to start organizing conversations."
            action={
              <Button type="button" size="sm" className="min-h-11 gap-1.5 sm:min-h-9" onClick={fn()}>
                <Plus aria-hidden="true" className="size-4" />
                Create channel
              </Button>
            }
          />
        </div>
        <div className="flex min-h-64 flex-col rounded-xl border border-border bg-card/30 p-4">
          <EmptyState
            icon={Hash}
            label="No channels yet"
            description="Channels will appear here once an admin adds them."
          />
        </div>
      </div>
    </div>
  ),
}

export const SidebarEmptyZeroChannels: Story = {
  render: () => (
    <div className="flex min-h-screen items-start justify-center bg-background p-6">
      <SidebarEmptyExample isAdmin withEmptyCategory={false} />
    </div>
  ),
}

export const SidebarEmptyCategoryAdmin: Story = {
  render: () => (
    <div className="flex min-h-screen items-start justify-center bg-background p-6">
      <SidebarEmptyExample isAdmin withEmptyCategory />
    </div>
  ),
}

export const SidebarEmptyCategoryMember: Story = {
  render: () => (
    <div className="flex min-h-screen items-start justify-center bg-background p-6">
      <SidebarEmptyExample isAdmin={false} withEmptyCategory />
    </div>
  ),
}

export const CreateBotDeadEnds: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex max-w-xl flex-col gap-6 rounded-xl border border-border bg-card p-6">
        <BotMachineField
          machines={[]}
          machineId=""
          onChange={fn()}
          onOpenMachines={fn()}
          radioName="story-zero-machines"
        />
        <BotMachineField
          machines={OFFLINE_MACHINES}
          machineId=""
          onChange={fn()}
          onOpenMachines={fn()}
          radioName="story-offline-machines"
        />
        <BotRuntimeFields
          options={[]}
          runtime=""
          model={null}
          onRuntimeChange={fn()}
          onModelChange={fn()}
          onOpenMachines={fn()}
        />
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          <WifiOff aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">Machine offline — reconnect it to switch AI agent or model.</span>
          <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 sm:min-h-7" onClick={fn()}>
            Reconnect machine
          </Button>
        </div>
      </div>
    </div>
  ),
}

export const MachineCardZeroRuntimes: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto max-w-2xl">
        <MachineCard
          machine={{
            id: "m-online-empty",
            hostname: "studio-macbook",
            displayName: "Studio MacBook",
            platform: "darwin",
            arch: "arm64",
            osRelease: "24.0.0",
            daemonVersion: "0.1.97",
            lastSeenAt: "2026-12-16T04:00:00.000Z",
            status: "online",
            availableRuntimes: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-16T04:00:00.000Z",
          }}
          onDelete={fn()}
          onReconnect={fn()}
          onRefresh={fn()}
        />
      </div>
    </div>
  ),
}
