import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { pickMaskedBotStatus, type BotAccessMode } from "@alook/shared"
import { Bell, Bot, Eye, Hash, Link2, Settings, Shield, Users } from "@/components/icons/lucide"
import {
  ServerBotPrivacyView,
  type BotServerPreferenceToggle,
  type ServerBotPrivacyItem,
} from "@/components/community/settings/server-bot-privacy-panel"
import { SettingsShell, SettingsShellPanel, type SettingsShellTab } from "@/components/community/settings/settings-shell"
import type { SettingsSection } from "@/components/community/settings/settings-types"
import { MemberList } from "@/components/community/members/member-list"
import { ProfileCard } from "@/components/community/social/profile-card"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import type { CommunityProfile, Member } from "@/lib/community/models/people"
import technostalgia from "@/components/brand/technostalgia-community"
import { AccountFixtures } from "../../preview/business-fixtures"

const TABS: SettingsShellTab<SettingsSection>[] = [
  { value: "overview", label: "Overview", icon: Settings, groupLabel: "Admin" },
  { value: "trust", label: "Trust", icon: Shield },
  { value: "members", label: "Members", icon: Users },
  { value: "channels", label: "Channels", icon: Hash },
  { value: "invites", label: "Invites", icon: Link2 },
  { value: "notifications", label: "Notifications", icon: Bell, groupLabel: "Personal" },
  { value: "bot-privacy", label: "Bot privacy", icon: Bot },
  { value: "appearance", label: "Appearance", icon: Eye },
]

const INITIAL_BOTS: ServerBotPrivacyItem[] = [
  {
    id: "bot-alli",
    name: "Alli",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    botAccessMode: "read_write",
  },
  {
    id: "bot-evan",
    name: "Evan You",
    hideMyBots: false,
    allowBotInPrivateWithoutOwner: true,
    botAccessMode: "read_only",
  },
  {
    id: "bot-claudette",
    name: "Claudette",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    botAccessMode: "read_write",
  },
]

function nextAccessMode(toggle: BotServerPreferenceToggle): BotAccessMode {
  return toggle.checked ? "read_only" : "read_write"
}

function ServerBotPrivacyShowcase({
  mode = "light",
  mobile = false,
  initialHideMyBots = true,
  initialAllowWithoutOwner = false,
  initialAccessMode = "read_write",
}: {
  mode?: "light" | "dark"
  mobile?: boolean
  initialHideMyBots?: boolean
  initialAllowWithoutOwner?: boolean
  initialAccessMode?: BotAccessMode
}) {
  const [section, setSection] = useState<SettingsSection>("bot-privacy")
  const [hideMyBots, setHideMyBots] = useState(initialHideMyBots)
  const [allowWithoutOwner, setAllowWithoutOwner] = useState(initialAllowWithoutOwner)
  const [botAccessMode, setBotAccessMode] = useState<BotAccessMode>(initialAccessMode)
  const [bots, setBots] = useState<ServerBotPrivacyItem[]>(INITIAL_BOTS)

  return (
    <div
      data-alook="app-shell"
      data-tn-mode={mode}
      className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex min-h-screen w-full items-center justify-center bg-background p-0 text-foreground sm:p-6`}
    >
      <div
        data-alook="settings-dialog"
        className={
          mobile
            ? "flex h-211 w-97.5 max-w-full flex-col overflow-hidden bg-sidebar"
            : "flex h-185 w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-border/60 bg-sidebar shadow-lg"
        }
      >
        <SettingsShell
          value={section}
          onValueChange={setSection}
          label="Alook Studio"
          title="Bot privacy"
          tabs={TABS}
          onClose={fn()}
        >
          <SettingsShellPanel value="bot-privacy">
            <ServerBotPrivacyView
              hideMyBots={hideMyBots}
              allowWithoutOwner={allowWithoutOwner}
              botAccessMode={botAccessMode}
              bots={bots}
              onToggle={(toggle) => {
                const { botId, key, checked } = toggle
                if (!botId) {
                  if (key === "hideMyBots") setHideMyBots(checked)
                  else if (key === "allowBotInPrivateWithoutOwner") setAllowWithoutOwner(checked)
                  else setBotAccessMode(nextAccessMode(toggle))
                }
                setBots((prev) =>
                  prev.map((bot) => {
                    if (botId && bot.id !== botId) return bot
                    if (key === "hideMyBots" || key === "allowBotInPrivateWithoutOwner") {
                      return { ...bot, [key]: checked }
                    }
                    return { ...bot, botAccessMode: nextAccessMode(toggle) }
                  }),
                )
              }}
            />
          </SettingsShellPanel>
        </SettingsShell>
      </div>
    </div>
  )
}

const MASKED_ALLI_STATUS = pickMaskedBotStatus("u-alli")

const HIDDEN_MEMBERS: Member[] = [
  { id: "m-gus", userId: "u-gus", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, role: "owner", status: "online", sub: "Shipping" },
  { id: "m-maya", userId: "u-maya", name: "Maya", discriminator: "4420", avatar: "M", avatarVersion: 0, role: "member", status: "online", sub: "" },
  { id: "m-alli", userId: "u-alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, role: "member", status: "online", sub: "", kind: "human", statusEmoji: MASKED_ALLI_STATUS.statusEmoji, statusText: MASKED_ALLI_STATUS.statusText },
]

const OWNER_MEMBERS: Member[] = [
  { id: "m-gus", userId: "u-gus", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, role: "owner", status: "online", sub: "Shipping" },
  { id: "m-maya", userId: "u-maya", name: "Maya", discriminator: "4420", avatar: "M", avatarVersion: 0, role: "member", status: "online", sub: "" },
  { id: "m-alli", userId: "u-alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, role: "member", status: "online", sub: "", kind: "bot" },
]

const HIDDEN_PROFILES = new Map<string, CommunityProfile>([
  ["u-alli", { id: "u-alli", name: "Alli", discriminator: "6011", avatar: "A", aboutMe: "", presence: "online", kind: "human", statusEmoji: MASKED_ALLI_STATUS.statusEmoji, statusText: MASKED_ALLI_STATUS.statusText }],
])

const OWNER_PROFILES = new Map<string, CommunityProfile>([
  ["u-alli", { id: "u-alli", name: "Alli", discriminator: "6011", avatar: "A", aboutMe: "THE DESIGNER", presence: "online", kind: "bot", botRuntime: "claude" }],
])

function HiddenVsOwnerComparison({ mode = "light" }: { mode?: "light" | "dark" }) {
  return (
    <AccountFixtures>
      <div
        data-alook="app-shell"
        data-tn-mode={mode}
        className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} min-h-screen w-full bg-background p-8 text-foreground`}
      >
        <div className="mx-auto grid max-w-5xl grid-cols-1 gap-8 lg:grid-cols-2">
          <section className="space-y-4">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-foreground">Hidden server view (Hide my bots ON)</div>
              <p className="text-xs text-muted-foreground">Uniform human appearance: no Bot badge, stable human status preset, no CLI or owner info.</p>
            </div>
            <div className="h-56 overflow-hidden rounded-xl border border-border/70 bg-sidebar">
              <MemberList
                scopeId="preview-hidden-members"
                members={HIDDEN_MEMBERS}
                myRole="member"
                currentUserId="u-maya"
              />
            </div>
            <CommunityPreviewProfileOwner profiles={HIDDEN_PROFILES}>
              <div className="w-80">
                <ProfileCard
                  embedded
                  bp="desktop"
                  x={0}
                  y={0}
                  onClose={fn()}
                  friendAction={{ status: "none" }}
                  onAddFriend={fn()}
                  data={{
                    userId: "u-alli",
                    name: "Alli",
                    discriminator: "6011",
                    avatar: "A",
                    about: "THE DESIGNER",
                    contextLabel: "Member",
                    mutual: 1,
                    presence: "online",
                    identity: { kind: "human" },
                  }}
                />
              </div>
            </CommunityPreviewProfileOwner>
          </section>

          <section className="space-y-4">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-foreground">Friend / Owner view</div>
              <p className="text-xs text-muted-foreground">Accepted friends and the bot&apos;s owner still see Bot badge, CLI runtime, and owner link.</p>
            </div>
            <div className="h-56 overflow-hidden rounded-xl border border-border/70 bg-sidebar">
              <MemberList
                scopeId="preview-owner-members"
                members={OWNER_MEMBERS}
                myRole="owner"
                currentUserId="u-gus"
              />
            </div>
            <CommunityPreviewProfileOwner profiles={OWNER_PROFILES}>
              <div className="w-80">
                <ProfileCard
                  embedded
                  bp="desktop"
                  x={0}
                  y={0}
                  onClose={fn()}
                  canMessage
                  data={{
                    userId: "u-alli",
                    name: "Alli",
                    discriminator: "6011",
                    avatar: "A",
                    about: "THE DESIGNER",
                    mutual: 1,
                    presence: "online",
                    identity: {
                      kind: "bot",
                      runtime: "claude",
                      ownerProfile: { id: "u-gus", handle: "gus#1813" },
                      ownedByViewer: false,
                    },
                  }}
                />
              </div>
            </CommunityPreviewProfileOwner>
          </section>
        </div>
      </div>
    </AccountFixtures>
  )
}

const meta: Meta<typeof ServerBotPrivacyShowcase> = {
  title: "Web/Business/Server Bot Privacy",
  component: ServerBotPrivacyShowcase,
  parameters: { layout: "fullscreen" },
}
export default meta

type Story = StoryObj<typeof ServerBotPrivacyShowcase>
export const DesktopLight: Story = { render: () => <ServerBotPrivacyShowcase mode="light" /> }
export const DesktopDark: Story = {
  globals: { theme: "dark" },
  render: () => <ServerBotPrivacyShowcase mode="dark" />,
}
export const MobileLight390: Story = { render: () => <ServerBotPrivacyShowcase mode="light" mobile /> }
export const HiddenVsOwnerPreview: Story = { render: () => <HiddenVsOwnerComparison mode="light" /> }
