import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { renderBotListView } from "@/components/community/bots/bot-list-view"
import { BotRolesDialog } from "@/components/community/bots/bot-roles-dialog"
import { CreateBotSheet } from "@/components/community/bots/create-bot-sheet"
import type {
  BotListController,
  BotListOverlaySlots,
} from "@/components/community/bots/bot-list-types"
import type { BotRoleTemplateId } from "@/lib/community/bots/bot-role-templates"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { communityKeys } from "@/lib/query-keys"
import { AccountFixtures } from "../../preview/business-fixtures"

const DEMO_MACHINE: MachineSummary = {
  id: "m-macbook",
  displayName: "Alex's MacBook Pro",
  hostname: "alex-mbp.local",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.3.0",
  daemonVersion: "26.12.2804",
  status: "online",
  lastSeenAt: "2026-12-29T08:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-29T08:00:00.000Z",
  availableRuntimes: [
    { id: "claude", version: "1.0.35", status: "healthy" },
    { id: "codex-cli", version: "0.42.0", status: "healthy" },
  ],
}

const EMPTY_OVERLAYS: BotListOverlaySlots = {
  billing: <span />,
  create: <span />,
  roles: null,
  help: <span />,
  edit: <span />,
  memberships: null,
  webhooks: null,
  activity: <span />,
  bug: null,
  deleteDialog: <span />,
  resetDialog: <span />,
  resetMachineDialog: <span />,
}

const noop = fn()
const asyncNoop = fn(async () => {})

function makeEmptyBotController(overrides: Partial<BotListController> = {}): BotListController {
  return {
    viewPlan: noop,
    billingOpen: false,
    setBillingOpen: noop,
    canShowLimit: false,
    bots: [],
    planSummary: null,
    isCreateDisabled: false,
    pendingActiveBotIds: new Set(),
    setBotActive: asyncNoop,
    initialError: false,
    retryInitialLoad: noop,
    retryingInitialLoad: false,
    isLoading: false,
    machines: [DEMO_MACHINE],
    machinesLoading: false,
    machinesUnknown: false,
    profilesByUserId: new Map(),
    createOpen: false,
    setCreateOpen: noop,
    rolesOpen: false,
    setRolesOpen: noop,
    openBrowseRoles: noop,
    openCreateWithTemplate: noop,
    editingBot: null,
    setEditingBot: noop,
    editOpen: false,
    setEditOpen: noop,
    membershipBot: null,
    membershipsOpen: false,
    setMembershipsOpen: noop,
    membershipsGeneration: 0,
    openMemberships: noop,
    webhooksBot: null,
    webhooksOpen: false,
    setWebhooksOpen: noop,
    webhooksGeneration: 0,
    openWebhooks: noop,
    activityBot: null,
    activityOpen: false,
    activityGeneration: 0,
    openActivity: noop,
    onActivityOpenChange: noop,
    onActivityOpenChangeComplete: noop,
    bugReportBot: null,
    setBugReportBot: noop,
    bugReportOpen: false,
    setBugReportOpen: noop,
    confirmDelete: null,
    setConfirmDelete: noop,
    confirmReset: null,
    setConfirmReset: noop,
    confirmResetMachine: null,
    setConfirmResetMachine: noop,
    collapsedMachines: new Set(),
    setCollapsedMachines: noop,
    helpOpen: false,
    setHelpOpen: noop,
    createLabel: "Create a bot",
    groups: [],
    highlightId: null,
    groupRefs: { current: {} },
    startingBotChat: false,
    askBotToCreate: asyncNoop,
    chatWithBot: asyncNoop,
    openCreate: noop,
    openMachines: noop,
    bringMachineOnline: noop,
    machineName: () => DEMO_MACHINE.displayName,
    deleteConfirmedBot: asyncNoop,
    resetConfirmedBot: asyncNoop,
    resetConfirmedMachine: asyncNoop,
    ...overrides,
  }
}

function SeededMachine({ children }: { children: React.ReactNode }) {
  const registry = useOptionalCommunityDbRegistry()
  useState(() => {
    registry?.queryClient.setQueryData(
      communityKeys.machines(),
      { machines: [DEMO_MACHINE], complete: true, observed: true, source: "network" },
      { updatedAt: Date.now() + 365 * 864e5 },
    )
    return true
  })
  return <>{children}</>
}

function EmptyBotsPreview() {
  const [rolesOpen, setRolesOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [templateId, setTemplateId] = useState<BotRoleTemplateId | null>(null)
  const openCreateWithTemplate = (id: BotRoleTemplateId | null) => {
    setRolesOpen(false)
    setTemplateId(id)
    setCreateOpen(true)
  }
  const controller = makeEmptyBotController({
    openCreate: () => openCreateWithTemplate(null),
    openBrowseRoles: () => setRolesOpen(true),
    rolesOpen,
    setRolesOpen,
    createOpen,
    setCreateOpen,
    initialCreateTemplateId: templateId,
    openCreateWithTemplate,
  })
  return (
    <AccountFixtures>
      <SeededMachine>
        <div className="flex h-screen w-full flex-col bg-background text-foreground">
          {renderBotListView({}, controller, {
            ...EMPTY_OVERLAYS,
            create: (
              <CreateBotSheet
                open={createOpen}
                onOpenChange={setCreateOpen}
                avatarSeed="bot-templates-preview"
                initialTemplateId={templateId}
              />
            ),
            roles: (
              <BotRolesDialog
                open={rolesOpen}
                onOpenChange={setRolesOpen}
                onPickRole={openCreateWithTemplate}
                onStartBlank={() => openCreateWithTemplate(null)}
              />
            ),
          })}
        </div>
      </SeededMachine>
    </AccountFixtures>
  )
}

function CreateBotPreview({
  initialTemplateId = null,
}: {
  initialTemplateId?: BotRoleTemplateId | null
}) {
  return (
    <AccountFixtures>
      <SeededMachine>
        <div className="min-h-screen bg-background">
          <CreateBotSheet
            open
            onOpenChange={noop}
            avatarSeed="bot-templates-preview"
            initialTemplateId={initialTemplateId}
          />
        </div>
      </SeededMachine>
    </AccountFixtures>
  )
}

function BrowseRolesPreview() {
  return (
    <AccountFixtures>
      <div className="min-h-screen bg-background">
        <BotRolesDialog open onOpenChange={noop} onPickRole={noop} onStartBlank={noop} />
      </div>
    </AccountFixtures>
  )
}

const meta = {
  title: "Web/Business/Bot Templates",
  parameters: { layout: "fullscreen" },
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const dark = { globals: { theme: "dark" } } as const

export const EmptyBotsLight: Story = { render: () => <EmptyBotsPreview /> }
export const EmptyBotsDark: Story = { ...dark, render: () => <EmptyBotsPreview /> }
export const BrowseRolesLight: Story = { render: () => <BrowseRolesPreview /> }
export const BrowseRolesDark: Story = { ...dark, render: () => <BrowseRolesPreview /> }
export const CreateBotWithRoleLight: Story = {
  render: () => <CreateBotPreview initialTemplateId="design-frontend" />,
}
export const CreateBotWithRoleDark: Story = {
  ...dark,
  render: () => <CreateBotPreview initialTemplateId="design-frontend" />,
}
