import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import type { BotTriggerCategory } from "@alook/shared"
import { AgentAvatar } from "@/components/avatar"
import { BotLocalTriggerCreateCard } from "@/components/community/bots/bot-local-trigger-create-card"
import { BotTriggerProviderChooser } from "@/components/community/bots/bot-trigger-provider-chooser"
import { BotTriggersListPanel } from "@/components/community/bots/bot-triggers-list-panel"
import { BotWebhooksSheet } from "@/components/community/bots/bot-webhooks-sheet"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"

const BOT = {
  id: "demo-bot-maia",
  name: "Maia",
  image: "avatar:beam:demo-maia",
}

const DEMO_USER = {
  id: "demo-gus",
  email: "gus@example.com",
}

const EMPTY_WEBHOOK_MSW_HANDLERS = [
  http.get("*/api/community/bots/:botId/webhooks", () => communityJson({ webhooks: [] })),
  ...previewNetworkHandlers,
]

function SheetShell({ children }: { children: React.ReactNode }) {
  return (
    <Fixtures accountId={DEMO_USER.id}>
      <CurrentUserProvider initialUser={DEMO_USER}>
        <div className="min-h-screen bg-background p-6">
          <CommunitySheet
            open
            onOpenChange={() => {}}
            title="Triggers"
            description={(
              <span className="flex min-w-0 items-center gap-2">
                <AgentAvatar name={BOT.name} avatarUrl={BOT.image} seed={BOT.id} size={24} />
                <span className="min-w-0 truncate" title={BOT.name}>
                  {BOT.name}
                </span>
              </span>
            )}
            bodyClassName="flex flex-col gap-6"
          >
            {children}
          </CommunitySheet>
        </div>
      </CurrentUserProvider>
    </Fixtures>
  )
}

function AppsChooserDemo() {
  const [activeTab, setActiveTab] = useState<BotTriggerCategory>("webhook")
  const [showLocal, setShowLocal] = useState(false)

  return (
    <SheetShell>
      {showLocal ? (
        <BotLocalTriggerCreateCard
          bot={BOT}
          onBack={() => setShowLocal(false)}
          onCloseSheet={() => {}}
        />
      ) : (
        <BotTriggersListPanel
          botName={BOT.name}
          activeTab={activeTab}
          imTriggers={[]}
          emailTriggers={[]}
          webhookTriggers={[]}
          emptyState={(
            <BotTriggerProviderChooser
              category={activeTab}
              canGoBack={false}
              onSelect={() => {}}
              onSelectLocalTrigger={activeTab === "webhook" ? () => setShowLocal(true) : undefined}
              onCancel={() => {}}
            />
          )}
          actions={{ onTabChange: setActiveTab }}
        />
      )}
    </SheetShell>
  )
}

function LocalTriggerSelectedDemo() {
  return (
    <SheetShell>
      <BotLocalTriggerCreateCard bot={BOT} onBack={() => {}} onCloseSheet={() => {}} />
    </SheetShell>
  )
}

function InteractiveWebhooksSheetDemo() {
  const [open, setOpen] = useState(true)
  return (
    <Fixtures accountId={DEMO_USER.id}>
      <CurrentUserProvider initialUser={DEMO_USER}>
        <div className="min-h-screen bg-background p-6">
          <BotWebhooksSheet bot={BOT} open={open} onOpenChange={setOpen} />
        </div>
      </CurrentUserProvider>
    </Fixtures>
  )
}

const meta: Meta<typeof LocalTriggerSelectedDemo> = {
  title: "Web/Business/Bot Local Trigger Option",
  component: LocalTriggerSelectedDemo,
  parameters: {
    layout: "fullscreen",
    msw: { handlers: EMPTY_WEBHOOK_MSW_HANDLERS },
  },
}

export default meta
type Story = StoryObj<typeof meta>

export const AppsChooserLight: Story = {
  render: () => <AppsChooserDemo />,
}

export const LocalTriggerSelectedLight: Story = {
  render: () => <LocalTriggerSelectedDemo />,
}

export const LocalTriggerSelectedDark: Story = {
  globals: { theme: "dark" },
  render: () => <LocalTriggerSelectedDemo />,
}

export const InteractiveRealSheet: Story = {
  render: () => <InteractiveWebhooksSheetDemo />,
}
