import type { BotCreationSubmit } from "./community-bot-creation"
import type { ServerSetupSubmit } from "./community-server-setup"

export type PlatformMachineRequest =
  | { action: "list" }
  | { action: "backends"; machineId: string }
  | { action: "models"; machineId: string; backendId: string; model?: string; refresh?: boolean; requestId?: string }

export type PlatformBotRequest = { action: "list" } | ({ action: "create" } & BotCreationSubmit)

export type PlatformServerRequest = { action: "setup" } & ServerSetupSubmit
