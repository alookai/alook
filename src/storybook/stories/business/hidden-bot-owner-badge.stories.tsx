import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { pickMaskedBotStatus } from "@alook/shared"
import { HiddenBotBadge } from "@/components/community/members/hidden-bot-badge"
import { MemberList } from "@/components/community/members/member-list"
import { ProfileCard } from "@/components/community/social/profile-card"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import type { CommunityProfile, Member } from "@/lib/community/models/people"
import technostalgia from "@/components/brand/technostalgia-community"
import { AccountFixtures } from "../../preview/business-fixtures"

const BOBI_MASKED = pickMaskedBotStatus("u-bobi")

const SERVER_MEMBERS: Member[] = [
  {
    id: "m-gus",
    userId: "u-gus",
    name: "Gus",
    discriminator: "1813",
    avatar: "G",
    avatarVersion: 0,
    role: "owner",
    status: "online",
    sub: "Shipping v0.1.102",
    kind: "human",
  },
  {
    id: "m-carol",
    userId: "u-carol",
    name: "Carol",
    discriminator: "2041",
    avatar: "C",
    avatarVersion: 0,
    role: "admin",
    status: "online",
    sub: "",
    kind: "human",
  },
  {
    id: "m-maya",
    userId: "u-maya",
    name: "Maya",
    discriminator: "4420",
    avatar: "M",
    avatarVersion: 0,
    role: "member",
    status: "online",
    sub: "",
    statusEmoji: "🎧",
    statusText: "Vibing",
    kind: "human",
  },
  {
    id: "m-alli",
    userId: "u-alli",
    name: "Alli",
    discriminator: "6011",
    avatar: "A",
    avatarVersion: 0,
    role: "member",
    status: "online",
    sub: "",
    statusEmoji: "🦥",
    statusText: "Chillin'",
    kind: "human",
  },
  {
    id: "m-bobi",
    userId: "u-bobi",
    name: "Bobi",
    discriminator: "7290",
    avatar: "B",
    avatarVersion: 0,
    role: "member",
    status: "online",
    sub: "",
    statusEmoji: BOBI_MASKED.statusEmoji,
    statusText: BOBI_MASKED.statusText,
    kind: "human",
  },
  {
    id: "m-sam",
    userId: "u-sam",
    name: "Sam",
    discriminator: "3319",
    avatar: "S",
    avatarVersion: 0,
    role: "member",
    status: "online",
    sub: "",
    kind: "human",
  },
  {
    id: "m-alex",
    userId: "u-alex",
    name: "Alex",
    discriminator: "8104",
    avatar: "X",
    avatarVersion: 0,
    role: "member",
    status: "offline",
    sub: "",
    kind: "human",
  },
]

const OWNER_HIDDEN_BOT_IDS = new Set(["u-alli", "u-bobi"])

const OWNER_BOT_PROFILES = new Map<string, CommunityProfile>([
  [
    "u-alli",
    {
      id: "u-alli",
      name: "Alli",
      discriminator: "6011",
      avatar: "A",
      aboutMe: "THE DESIGNER",
      presence: "online",
      kind: "bot",
      botRuntime: "claude",
      statusEmoji: "🔥",
      statusText: "Crafting",
    },
  ],
])

function Stage({
  mode,
  align = "center",
  children,
}: {
  mode: "light" | "dark"
  align?: "center" | "top"
  children: React.ReactNode
}) {
  return (
    <AccountFixtures>
      <div
        data-alook="app-shell"
        data-tn-mode={mode}
        className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex min-h-screen w-full justify-center bg-background text-foreground ${align === "top" ? "items-start px-8 pt-12 pb-8" : "items-center p-8"}`}
      >
        {children}
      </div>
    </AccountFixtures>
  )
}

function MemberListComparison({ mode }: { mode: "light" | "dark" }) {
  return (
    <Stage mode={mode}>
      <div className="grid w-full max-w-210 grid-cols-1 gap-8 md:grid-cols-2">
        <section className="space-y-2.5">
          <div className="space-y-0.5 px-1">
            <div className="text-sm font-semibold text-foreground">Owner view (Hide my bots ON)</div>
            <p className="text-xs text-muted-foreground">
              Masked human status plus quiet owner-only Hidden badge on Alli and Bobi.
            </p>
          </div>
          <div className="h-124 w-full max-w-95 overflow-hidden rounded-xl border border-border bg-background shadow-sm">
            <MemberList
              scopeId={`hidden-owner-${mode}`}
              members={SERVER_MEMBERS}
              myRole="owner"
              currentUserId="u-gus"
              hiddenBotIds={OWNER_HIDDEN_BOT_IDS}
              onOpenProfile={fn()}
            />
          </div>
        </section>

        <section className="space-y-2.5">
          <div className="space-y-0.5 px-1">
            <div className="text-sm font-semibold text-foreground">Other member view (same server)</div>
            <p className="text-xs text-muted-foreground">
              Zero badge, zero tooltip, zero DOM marker — uniform human rows.
            </p>
          </div>
          <div className="h-124 w-full max-w-95 overflow-hidden rounded-xl border border-border bg-background shadow-sm">
            <MemberList
              scopeId={`hidden-non-owner-${mode}`}
              members={SERVER_MEMBERS}
              myRole="member"
              currentUserId="u-maya"
              onOpenProfile={fn()}
            />
          </div>
        </section>
      </div>
    </Stage>
  )
}

function ProfileCardShowcase({
  mode,
  defaultPreviewAsOthers = false,
}: {
  mode: "light" | "dark"
  defaultPreviewAsOthers?: boolean
}) {
  return (
    <Stage mode={mode} align="top">
      <CommunityPreviewProfileOwner profiles={OWNER_BOT_PROFILES}>
        <div className="w-80">
          <ProfileCard
            embedded
            bp="desktop"
            x={0}
            y={0}
            onClose={fn()}
            canMessage
            onMessage={fn()}
            onOpenOwnerProfile={fn()}
            secondaryCard={null}
            hiddenInServer
            maskedStatus={{ emoji: "🦥", text: "Chillin'" }}
            defaultPreviewAsOthers={defaultPreviewAsOthers}
            data={{
              userId: "u-alli",
              name: "Alli",
              discriminator: "6011",
              avatar: "A",
              about: "THE DESIGNER",
              contextLabel: "Member",
              mutual: 2,
              presence: "online",
              statusEmoji: "🔥",
              statusText: "Crafting",
              identity: {
                kind: "bot",
                runtime: "claude",
                ownerProfile: { id: "u-gus", handle: "gus#1813" },
                ownedByViewer: true,
              },
            }}
          />
        </div>
      </CommunityPreviewProfileOwner>
    </Stage>
  )
}

const meta: Meta<typeof MemberListComparison> = {
  title: "Web/Business/Hidden Bot Owner Badge",
  component: MemberListComparison,
  parameters: { layout: "fullscreen" },
}
export default meta

type Story = StoryObj<typeof MemberListComparison>

export const BadgeStandalone: Story = {
  render: () => (
    <Stage mode="light">
      <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-5 py-4 shadow-sm">
        <span className="text-sm font-medium text-foreground">Alli</span>
        <HiddenBotBadge userId="u-alli" />
      </div>
    </Stage>
  ),
}

export const MemberListLight: Story = {
  render: () => <MemberListComparison mode="light" />,
}

export const MemberListDark: Story = {
  globals: { theme: "dark" },
  render: () => <MemberListComparison mode="dark" />,
}

export const ProfileCardOwnerDefaultLight: Story = {
  render: () => <ProfileCardShowcase mode="light" defaultPreviewAsOthers={false} />,
}

export const ProfileCardOwnerDefaultDark: Story = {
  globals: { theme: "dark" },
  render: () => <ProfileCardShowcase mode="dark" defaultPreviewAsOthers={false} />,
}

export const ProfileCardViewingAsOthersLight: Story = {
  render: () => <ProfileCardShowcase mode="light" defaultPreviewAsOthers={true} />,
}

export const ProfileCardViewingAsOthersDark: Story = {
  globals: { theme: "dark" },
  render: () => <ProfileCardShowcase mode="dark" defaultPreviewAsOthers={true} />,
}
