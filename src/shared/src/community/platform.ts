import type { BotCreationSubmit } from "./bot-creation"
import type { BotTriggerRequestSubmit } from "./bot-trigger-request"
import type { ServerSetupSubmit } from "./server-setup"

export type PlatformMachineRequest =
  | { action: "list" }
  | { action: "backends"; machineId: string }
  | { action: "models"; machineId: string; backendId: string; model?: string; refresh?: boolean; requestId?: string }

export type PlatformBotRequest = { action: "list" } | ({ action: "create" } & BotCreationSubmit)

export type PlatformServerRequest = { action: "setup" } & ServerSetupSubmit

export type PlatformTriggerRequest =
  | { action: "list" }
  | { action: "deliveries"; triggerId: string; limit?: number }
  | { action: "test"; triggerId: string }
  | { action: "qr"; triggerId: string }
  | { action: "submit"; request: BotTriggerRequestSubmit }
