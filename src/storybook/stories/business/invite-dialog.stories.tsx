import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { useState } from "react"
import { fn } from "storybook/test"
import {
  BUSINESS_SCHEMA_VERSION,
  CommunityAcceptedFriendsReadSchema,
  CommunityInvitesReadSchema,
  CommunityPresenceReadSchema,
} from "@alook/shared"
import { InviteDialog } from "@/components/community/social/invite-dialog"
import { Button } from "@/components/ui/button"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import {
  fixtureProfiles,
  fixtureResources,
  fixtureServerId,
  fixtureTime,
  fixtureViewer,
} from "../../preview/read-fixtures"

const INVITABLE_FRIEND_IDS = ["demo-alli", "demo-cecilia", "demo-claudette", "demo-evan"] as const

function makeFriendsHandler() {
  const resources = fixtureResources()
  const friends = INVITABLE_FRIEND_IDS.map((userId) => ({
    id: `rel-${userId}`,
    userId,
    sub: "",
  }))
  const payload = CommunityAcceptedFriendsReadSchema.parse({
    contractVersion: BUSINESS_SCHEMA_VERSION,
    friends,
    totalFriends: friends.length,
    resources: {
      ...resources,
      channels: [],
      memberships: [],
      messages: [],
      profiles: fixtureProfiles,
    },
  })
  return [
    http.get("*/api/community/friends/accepted", () => communityJson(payload)),
    http.get("*/api/community/friends/presence", () =>
      communityJson(
        CommunityPresenceReadSchema.parse({
          online: ["demo-alli", "demo-cecilia", "demo-claudette"],
          offline: ["demo-evan"],
        }),
      ),
    ),
  ]
}

function makeInviteHandlers(invite: {
  id: string
  token: string
  maxUses: number | null
  uses: number
  expiresAt: string | null
}) {
  const resources = fixtureResources()
  let createdSeq = 1
  return [
    ...makeFriendsHandler(),
    http.get(`*/api/community/servers/${fixtureServerId}/invites`, () =>
      communityJson(
        CommunityInvitesReadSchema.parse({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          serverId: fixtureServerId,
          invites: [{ ...invite, createdAt: fixtureTime, creatorId: fixtureViewer }],
          resources: { ...resources, channels: [], memberships: [], messages: [] },
        }),
      ),
    ),
    http.post(`*/api/community/servers/${fixtureServerId}/invites`, async ({ request }) => {
      const body = (await request.json().catch(() => ({}))) as {
        maxUses?: number
        expiresAt?: string
      }
      const next = {
        id: `storybook-created-${createdSeq}`,
        token: body.expiresAt || body.maxUses != null ? `tmpLink0${createdSeq}x` : `permLink${createdSeq}z`,
        maxUses: body.maxUses ?? null,
        uses: 0,
        expiresAt: body.expiresAt ?? null,
        createdAt: new Date().toISOString(),
      }
      createdSeq += 1
      return communityJson({ invite: next }, { status: 201 })
    }),
  ]
}

function InviteExample({
  onOpenChange,
  defaultOpen = false,
}: {
  onOpenChange: (open: boolean) => void
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <AccountFixtures>
      {!defaultOpen ? (
        <Button
          onClick={() => {
            setOpen(true)
            onOpenChange(true)
          }}
        >
          Open invite dialog
        </Button>
      ) : null}
      <InviteDialog
        open={open}
        onOpenChange={(value) => {
          setOpen(value)
          onOpenChange(value)
        }}
        serverId={fixtureServerId}
        serverName="Preview studio"
      />
    </AccountFixtures>
  )
}

const meta = {
  title: "Web/Business/Invite dialog",
  component: InviteExample,
  tags: ["autodocs", "ai-generated"],
  args: { onOpenChange: fn() },
  parameters: {
    docs: {
      description: {
        component:
          "Original dialog with a viewer-owned, read-only local invite fixture and an empty friends list. "
          + "The displayed storybook-local-invite code is a fake example; it cannot invite people. "
          + "Creation, revocation and sending commands remain unprovided and report errors if requested.",
      },
    },
  },
} satisfies Meta<typeof InviteExample>

export default meta
type Story = StoryObj<typeof meta>

export const ExistingLocalInvite: Story = {}

export const PermanentInviteOpen: Story = {
  args: { defaultOpen: true },
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: makeInviteHandlers({
        id: "storybook-perm-invite",
        token: "nC7ax53lwm",
        maxUses: null,
        uses: 3,
        expiresAt: null,
      }),
    },
  },
}

export const ExpiringInviteOpen: Story = {
  args: { defaultOpen: true },
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: makeInviteHandlers({
        id: "storybook-expiring-invite",
        token: "tmp7d0x9ab",
        maxUses: 10,
        uses: 0,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    },
  },
}
