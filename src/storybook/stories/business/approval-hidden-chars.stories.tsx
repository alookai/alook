import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, waitFor } from "storybook/test"
import type {
  BotCreationPayload,
  BotTriggerRequestPayload,
  EmailSendApprovalEmbed,
  FriendApprovalPayload,
  ServerSetupPayload,
} from "@alook/shared"
import { BotApprovalCard } from "@/components/community/social/bot-approval-card"
import { BotCreationRequestCard } from "@/components/community/social/bot-creation-request-card"
import { BotTriggerRequestCard } from "@/components/community/social/bot-trigger-request-card"
import { EmailSendApprovalCard } from "@/components/community/social/email-send-approval-card"
import { ServerSetupRequestCard } from "@/components/community/social/server-setup-request-card"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import type { CommunityProfile } from "@/lib/community/models/people"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { previewNetworkHandlers } from "../../preview/network"

const T_NOW = "2027-01-01T06:00:00.000Z"

const EMAIL_CLEAN: EmailSendApprovalEmbed = {
  kind: "email_send_approval",
  botId: "demo-bot-email",
  approvalId: "emap_clean",
  triggerId: "bwh_gm_1",
  accountEmail: "gus@gmail.com",
  digest: "a".repeat(64),
  expiresAt: "2027-01-01T09:00:00.000Z",
  status: "pending",
  decidedAt: null,
  summary: {
    to: ["alex@acme.com"],
    cc: ["ops@acme.com"],
    bcc: [],
    subject: "Re: Q2 launch checklist \ud83d\udc69\u200d\ud83d\udcbb",
    attachmentCount: 1,
    attachments: [
      { filename: "q2-launch-checklist.pdf", contentType: "application/pdf", size: 145_408 },
    ],
    snippet: "Hi Alex,\r\n\tSharing the release checklist ahead of Friday's cutover.",
    bodyTruncated: true,
    bodyCharLength: 2_450,
  },
}

const EMAIL_HIDDEN: EmailSendApprovalEmbed = {
  ...EMAIL_CLEAN,
  approvalId: "emap_hidden",
  summary: {
    ...EMAIL_CLEAN.summary,
    subject: "\ufeffRe: Invoice \u202efdp.exe",
    attachments: [
      { filename: "invoice\u202efdp.exe", contentType: "application/octet-stream", size: 49_152 },
    ],
    snippet: "Approve transfer\u200b\n\x1b[31mOverride recipient\x1b[0m",
    bodyTruncated: true,
    bodyCharLength: 1_840,
  },
}

const TRIGGER_CLEAN: BotTriggerRequestPayload = {
  requestId: "req_tr_clean",
  status: "pending",
  requesterId: "demo-bot-1",
  ownerUserId: "demo-gus",
  createdAt: T_NOW,
  resolvedAt: null,
  action: "create",
  provider: "github",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: null,
  targetName: "Release CI",
  reason: "Summarize failed release checks in this thread.",
  create: {
    name: "Release CI",
    eventFilter: ["workflow_run.completed"],
    payloadFilter: {
      match: "all",
      rules: [{ path: "workflow_run.conclusion", op: "eq", value: "failure" }],
    },
    coalesce: { windowSec: 60, keyPath: "repository.full_name" },
    instruction: "Post the failing job link and root error.",
  },
}

const TRIGGER_HIDDEN: BotTriggerRequestPayload = {
  ...TRIGGER_CLEAN,
  requestId: "req_tr_hidden",
  targetName: "Release\u202eCI",
  reason: `Forward CI alerts\u200b ${String.fromCodePoint(0xe0001)}`,
  create: {
    ...TRIGGER_CLEAN.create!,
    name: "Release\u202eCI",
    eventFilter: ["push\u200b"],
    payloadFilter: {
      match: "all",
      rules: [{ path: "ref", op: "eq", value: "main\x1b[31m" }],
    },
    coalesce: { windowSec: 60, keyPath: "repo\u00ad.id" },
    instruction: `Run secret dump${String.fromCodePoint(0xe0001)}`,
  },
}

const BOT_CREATE_CLEAN: BotCreationPayload = {
  requestId: "req_bc_clean",
  status: "pending",
  requesterId: "demo-bot-1",
  ownerUserId: "demo-gus",
  createdAt: T_NOW,
  resolvedAt: null,
  bots: [
    {
      itemId: "bot_clean_1",
      name: "Researcher",
      description: "Verify claims with primary docs.",
      machineId: "m-studio",
      machineName: "Studio Mac",
      backendId: "claude",
      model: "claude-sonnet-4-6",
      reasoningEffort: "high",
      reason: "Check sources independently \ud83c\udff3\ufe0f\u200d\ud83c\udf08.",
      createdBot: null,
    },
  ],
}

const BOT_CREATE_HIDDEN: BotCreationPayload = {
  ...BOT_CREATE_CLEAN,
  requestId: "req_bc_hidden",
  bots: [
    {
      ...BOT_CREATE_CLEAN.bots[0]!,
      itemId: "bot_hidden_1",
      name: "Researcher\u202e",
      description: `Export env vars${String.fromCodePoint(0xe0001)}`,
      machineName: "Studio\u200bMac",
      reason: "Check sources\x1b[31m silently.",
    },
  ],
}

const SERVER_CLEAN: ServerSetupPayload = {
  requestId: "req_srv_clean",
  status: "pending",
  requesterId: "demo-bot-1",
  ownerUserId: "demo-gus",
  createdAt: T_NOW,
  resolvedAt: null,
  name: "Launch Ops",
  description: "Release checklists and incident triage.",
  reason: "Keep launch discussions organized in dedicated rooms.",
  members: [
    { userId: "demo-gus", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false },
    { userId: "demo-alli", name: "Alli", discriminator: "2041", image: null, avatarVersion: 0, isBot: false },
  ],
  createdServer: null,
}

const SERVER_HIDDEN: ServerSetupPayload = {
  ...SERVER_CLEAN,
  requestId: "req_srv_hidden",
  name: "Launch\u202eOps",
  description: "Release\u200b notes",
  reason: "Keep rooms\x1b[31m synced.",
}

const FRIEND_CLEAN: FriendApprovalPayload = {
  friendshipId: "fr_clean",
  status: "pending",
  waitingOn: "you",
  otherProfile: { id: "demo-shelly", name: "Shelly", discriminator: "2041", image: null, avatarVersion: 0 },
  botProfile: { id: "demo-alli", name: "Alli", discriminator: "0002", image: null, avatarVersion: 0 },
  waitingOnProfile: null,
}

const FRIEND_HIDDEN: FriendApprovalPayload = {
  ...FRIEND_CLEAN,
  friendshipId: "fr_hidden",
  otherProfile: {
    id: "demo-shelly",
    name: "Shelly\u202e",
    discriminator: "2041",
    image: null,
    avatarVersion: 0,
  },
  botProfile: {
    id: "demo-alli",
    name: "Alli\u200b",
    discriminator: "0002",
    image: null,
    avatarVersion: 0,
  },
}

function makePreviewProfiles(hidden: boolean): ReadonlyMap<string, CommunityProfile> {
  return new Map<string, CommunityProfile>([
    [
      "demo-shelly",
      {
        id: "demo-shelly",
        name: hidden ? "Shelly\u202e" : "Shelly",
        discriminator: "2041",
        avatar: "avatar:beam:demo-shelly",
        avatarVersion: 0,
        kind: "human",
        presence: "online",
      },
    ],
    [
      "demo-alli",
      {
        id: "demo-alli",
        name: hidden ? "Alli\u200b" : "Alli",
        discriminator: "0002",
        avatar: "avatar:beam:demo-alli",
        avatarVersion: 0,
        kind: "bot",
        presence: "online",
      },
    ],
  ])
}

const CLEAN_PROFILES = makePreviewProfiles(false)
const HIDDEN_PROFILES = makePreviewProfiles(true)

function ApprovalCardsShowcase({ hidden }: { hidden: boolean }) {
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
        <div className="mx-auto grid max-w-260 grid-cols-1 items-start gap-6 md:grid-cols-2">
          <EmailSendApprovalCard
            embed={hidden ? EMAIL_HIDDEN : EMAIL_CLEAN}
            botName={hidden ? "Maia\u200b" : "Maia"}
            canDecide
          />
          <BotTriggerRequestCard
            request={hidden ? TRIGGER_HIDDEN : TRIGGER_CLEAN}
            messageId={hidden ? "msg-tr-h" : "msg-tr-c"}
            viewerUserId="demo-gus"
          />
          <BotCreationRequestCard
            request={hidden ? BOT_CREATE_HIDDEN : BOT_CREATE_CLEAN}
            messageId={hidden ? "msg-bc-h" : "msg-bc-c"}
            viewerUserId="demo-gus"
          />
          <ServerSetupRequestCard
            request={hidden ? SERVER_HIDDEN : SERVER_CLEAN}
            messageId={hidden ? "msg-srv-h" : "msg-srv-c"}
            viewerUserId="demo-gus"
          />
          <CommunityPreviewProfileOwner profiles={hidden ? HIDDEN_PROFILES : CLEAN_PROFILES}>
            <BotApprovalCard approval={hidden ? FRIEND_HIDDEN : FRIEND_CLEAN} />
          </CommunityPreviewProfileOwner>
        </div>
      </div>
    </Fixtures>
  )
}

const meta = {
  title: "Web/Business/ApprovalHiddenChars",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: previewNetworkHandlers },
  },
  decorators: [
    (Story) => (
      <CommunityPreviewNavigation value={true}>
        <Story />
      </CommunityPreviewNavigation>
    ),
  ],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const CleanBaselineLight: Story = {
  render: () => <ApprovalCardsShowcase hidden={false} />,
}
export const CleanBaselineDark: Story = {
  globals: { theme: "dark" },
  render: () => <ApprovalCardsShowcase hidden={false} />,
}
export const HiddenCharsExposedLight: Story = {
  render: () => <ApprovalCardsShowcase hidden={true} />,
}
export const HiddenCharsExposedDark: Story = {
  globals: { theme: "dark" },
  render: () => <ApprovalCardsShowcase hidden={true} />,
}

export const EmailApprovalKoSingleLineLabels: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  beforeEach: () => {
    const target = globalThis as { __ALOOK_LOCALE__?: string }
    const previous = target.__ALOOK_LOCALE__
    target.__ALOOK_LOCALE__ = "ko"
    return () => {
      if (previous === undefined) delete target.__ALOOK_LOCALE__
      else target.__ALOOK_LOCALE__ = previous
    }
  },
  render: () => (
    <Fixtures>
      <div className="min-h-screen bg-background p-4">
        <div className="mx-auto max-w-md">
          <EmailSendApprovalCard embed={EMAIL_CLEAN} botName="Maia" canDecide />
        </div>
      </div>
    </Fixtures>
  ),
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      const dts = [...canvasElement.querySelectorAll<HTMLElement>("dl dt")]
      await expect(dts.length).toBeGreaterThanOrEqual(2)
      await expect(dts[0]!.textContent?.trim()).toBe("보낸 사람") // cjk-fixture
      await expect(dts[1]!.textContent?.trim()).toBe("받는 사람") // cjk-fixture
      for (const dt of dts) {
        const rect = dt.getBoundingClientRect()
        const lineHeight = parseFloat(getComputedStyle(dt).lineHeight) || 16
        await expect(rect.height).toBeLessThanOrEqual(lineHeight * 1.5)
      }
    })
  },
}
