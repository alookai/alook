import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn, userEvent, waitFor, within, expect } from "storybook/test"
import type { ChannelBotDefaultPermission } from "@alook/shared"
import { MemberList } from "@/components/community/members/member-list"
import type { Member } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { AccountFixtures } from "../../preview/business-fixtures"

const SAMPLE_MEMBERS: Member[] = [
  { id: "m-owner", userId: "u-owner", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 0, role: "owner", status: "online", sub: "Shipping release" },
  { id: "m-admin", userId: "u-admin", name: "Carol", discriminator: "0003", avatar: "C", avatarVersion: 0, role: "admin", status: "online", sub: "" },
  { id: "m-bob", userId: "u-bob", name: "Bob", discriminator: "0002", avatar: "B", avatarVersion: 0, role: "member", status: "online", sub: "" },
  { id: "m-bot-admin", userId: "b-admin", name: "OpsBot", discriminator: "1001", avatar: "O", avatarVersion: 0, role: "admin", status: "online", sub: "", kind: "bot" },
  { id: "m-bot-read", userId: "b-read", name: "ReaderBot", discriminator: "1002", avatar: "R", avatarVersion: 0, role: "member", status: "online", sub: "", kind: "bot" },
  { id: "m-bot-hidden", userId: "b-hidden", name: "AuditBot", discriminator: "1003", avatar: "U", avatarVersion: 0, role: "member", status: "offline", sub: "", kind: "bot" },
]

function MemberListBotPermissionsStory({
  initialBotDefault = "write",
  isPrivate = false,
  canManage = true,
  isThread = false,
}: {
  initialBotDefault?: ChannelBotDefaultPermission
  isPrivate?: boolean
  canManage?: boolean
  isThread?: boolean
}) {
  const [query, setQuery] = useState("")
  const [botDefault, setBotDefault] = useState<ChannelBotDefaultPermission>(initialBotDefault)
  const filtered = query.trim()
    ? SAMPLE_MEMBERS.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()))
    : SAMPLE_MEMBERS
  const readOnlyUserIds = new Set<string>(
    botDefault === "read" ? ["b-read", "b-hidden"] : botDefault === "none" ? ["b-read"] : [],
  )
  const noAccessUserIds = new Set<string>(
    botDefault === "none" ? ["b-hidden"] : [],
  )
  const overridesByUserId = new Map<string, "write" | "read" | "none">(
    botDefault === "none" ? [["b-admin", "write"], ["b-read", "read"]] : [],
  )

  return (
    <div className="flex min-h-screen items-start justify-center bg-background p-6">
      <div className="h-140 w-95 overflow-hidden rounded-lg border border-border bg-background shadow-sm">
        <MemberList
          scopeId={`story-member-list-${initialBotDefault}-${isPrivate ? "private" : "public"}`}
          members={filtered}
          myRole={canManage ? "owner" : "member"}
          currentUserId={canManage ? "u-owner" : "u-bob"}
          onSearch={setQuery}
          onAddMember={isPrivate ? fn() : undefined}
          readOnlyPosters={{
            allowedUserIds: new Set(["b-admin"]),
            canManage,
            isReadOnlyChannel: false,
            botDefaultPermission: botDefault,
            readOnlyUserIds,
            noAccessUserIds,
            overridesByUserId,
            onSetPermission: canManage ? fn() : undefined,
            onResetPermission: canManage ? fn() : undefined,
            onSetBotDefaultPermission: canManage && !isThread ? setBotDefault : undefined,
          }}
        />
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Business/Member list",
  component: MemberListBotPermissionsStory,
  tags: ["autodocs", "ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "MemberList search header with admin-only Bot permissions dropdown for top-level server channels, including resting, open menu, private channel alongside Add members, and BotOff with 3-tier permission tabs.",
      },
    },
  },
} satisfies Meta<typeof MemberListBotPermissionsStory>

export default meta
type Story = StoryObj<typeof meta>

export const Resting: Story = {
  args: {
    initialBotDefault: "write",
    isPrivate: false,
    canManage: true,
  },
}

export const OpenMenu: Story = {
  args: {
    initialBotDefault: "write",
    isPrivate: false,
    canManage: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const trigger = canvas.getByTestId(tid.memberListBotPermissionsTrigger)
    await userEvent.click(trigger)
    await waitFor(async () => {
      await expect(within(document.body).getByTestId(tid.memberListBotPermissionOption("write"))).toBeVisible()
    })
  },
}

export const PrivateWithAddMembers: Story = {
  args: {
    initialBotDefault: "write",
    isPrivate: true,
    canManage: true,
  },
}

export const BotOffWithTabs: Story = {
  args: {
    initialBotDefault: "none",
    isPrivate: false,
    canManage: true,
  },
}
