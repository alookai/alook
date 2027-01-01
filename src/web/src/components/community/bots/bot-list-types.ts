
import type { Atom } from "@tanstack/react-store"
import type { BillingOffer, BotContextUsage, OwnedBotRuntimeEntry } from "@alook/shared"
import type { BotCapacitySummary, BotSummary } from "@/hooks/community/use-bots"
import type { PendingGmailOAuthHandoff } from "@/hooks/community/use-bot-webhooks"
import type { MachineSummary } from "@/hooks/community/use-machines"
import type { CommunityProfile } from "@/lib/community/models/people"
import type { BotRoleTemplateId } from "@/lib/community/bots/bot-role-templates"
import type { DesktopAgentInstallGuide } from "@/lib/community/desktop-onboarding-agents"
import type { UsageWindowDays } from "./bot-token-usage-model"

export type BotListProps = {
  onBack?: () => void
}

export type BotMachineGroup = {
  machineId: string
  machine: MachineSummary | null
  bots: BotSummary[]
}

export type BotStatusFilter = "all" | "online" | "offline"

export type BotListController = {
  viewPlan: () => void
  billingOpen: boolean
  setBillingOpen: (open: boolean) => void
  billingOffers?: readonly BillingOffer[]
  canShowLimit: boolean
  hidePlanSummary?: boolean
  bots: BotSummary[]
  planSummary: BotCapacitySummary | null
  isCreateDisabled: boolean
  pendingActiveBotIds: ReadonlySet<string>
  setBotActive: (bot: BotSummary, active: boolean) => Promise<void>
  initialError: boolean
  initialLoadError?: unknown
  retryInitialLoad: () => void
  retryingInitialLoad: boolean
  isLoading: boolean
  machines: MachineSummary[]
  machinesLoading: boolean
  machinesUnknown: boolean
  machinesError?: boolean
  needsAgent?: boolean
  retryingMachines?: boolean
  retryMachines?: () => void
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  botContextUsageById?: ReadonlyMap<string, BotContextUsage>
  botRuntimeById?: ReadonlyMap<string, OwnedBotRuntimeEntry>
  botRuntimeHydrated?: boolean
  createOpen: boolean
  setCreateOpen: Atom<boolean>["set"]
  rolesOpen?: boolean
  setRolesOpen?: Atom<boolean>["set"]
  installAgentOpen?: boolean
  setInstallAgentOpen?: Atom<boolean>["set"]
  installAgentId?: DesktopAgentInstallGuide["id"] | null
  openInstallAgent?: (agentId: DesktopAgentInstallGuide["id"]) => void
  refreshMachinesForInstall?: () => Promise<readonly MachineSummary[]>
  initialCreateTemplateId?: BotRoleTemplateId | null
  openBrowseRoles?: () => void
  openCreateWithTemplate?: (id: BotRoleTemplateId | null) => void
  editingBot: BotSummary | null
  setEditingBot: (bot: BotSummary | null) => void
  editOpen: boolean
  setEditOpen: (open: boolean) => void
  membershipBot: BotSummary | null
  membershipsOpen: boolean
  setMembershipsOpen: (open: boolean) => void
  membershipsGeneration: number
  openMemberships: (bot: BotSummary) => void
  webhooksBot: BotSummary | null
  webhooksOpen: boolean
  setWebhooksOpen: (open: boolean) => void
  webhooksGeneration: number
  openWebhooks: (bot: BotSummary) => void
  pendingGmailOAuth?: PendingGmailOAuthHandoff | null
  consumeGmailOAuth?: () => void
  activityBot: BotSummary | null
  activityOpen: boolean
  activityGeneration: number
  openActivity: (bot: BotSummary) => void
  onActivityOpenChange: (open: boolean) => void
  onActivityOpenChangeComplete: (open: boolean, generation: number) => void
  bugReportBot: Pick<BotSummary, "id" | "name"> | null
  setBugReportBot: (bot: Pick<BotSummary, "id" | "name"> | null) => void
  bugReportOpen: boolean
  setBugReportOpen: Atom<boolean>["set"]
  confirmDelete: BotSummary | null
  setConfirmDelete: (bot: BotSummary | null) => void
  confirmReset: BotSummary | null
  setConfirmReset: (bot: BotSummary | null) => void
  confirmResetMachine: string | null
  setConfirmResetMachine: Atom<string | null>["set"]
  collapsedMachines: Set<string>
  setCollapsedMachines: Atom<Set<string>>["set"]
  activeTab?: "manage" | "usage"
  setActiveTab?: Atom<"manage" | "usage">["set"]
  statusFilter?: BotStatusFilter
  setStatusFilter?: Atom<BotStatusFilter>["set"]
  usageWindowDays?: UsageWindowDays
  setUsageWindowDays?: Atom<UsageWindowDays>["set"]
  usageGroups?: BotMachineGroup[]
  usageLoading?: boolean
  usageError?: boolean
  retryUsageLoad?: () => void
  prefetchUsage?: () => void
  helpOpen: boolean
  setHelpOpen: Atom<boolean>["set"]
  createLabel: string
  groups: BotMachineGroup[]
  highlightId: string | null
  groupRefs: { current: Record<string, HTMLDivElement | null> }
  startingBotChat: boolean
  askBotToCreate: () => Promise<void>
  chatWithBot: (bot: BotSummary) => Promise<void>
  openCreate: () => void
  openMachines: () => void
  bringMachineOnline: (machineId: string) => void
  machineName: (machineId: string) => string
  deleteConfirmedBot: () => Promise<void>
  resetConfirmedBot: () => Promise<void>
  resetConfirmedMachine: () => Promise<void>
}

export type BotListOverlaySlots = {
  billing: React.ReactElement
  create: React.ReactElement
  roles: React.ReactElement | null
  installAgent?: React.ReactElement | null
  help: React.ReactElement
  edit: React.ReactElement
  memberships: React.ReactElement | null
  webhooks: React.ReactElement | null
  activity: React.ReactElement
  bug: React.ReactElement | null
  deleteDialog: React.ReactElement
  resetDialog: React.ReactElement
  resetMachineDialog: React.ReactElement
}
