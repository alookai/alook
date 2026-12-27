import { BOT_MODEL_NAME_MAX_LENGTH, requiresExplicitModel, validateRuntimeModelFormat } from "@alook/shared"

export interface BotCreateRequiredFields {
  name: string
  machineId: string
  runtime: string
  model: string | null
  catalogModelIds?: readonly string[]
}

export interface BotCreateFieldErrors {
  name?: string
  machineId?: string
  runtime?: string
  model?: string
}

export function validateBotCreateFields({
  name,
  machineId,
  runtime,
  model,
  catalogModelIds,
}: BotCreateRequiredFields): BotCreateFieldErrors {
  const errors: BotCreateFieldErrors = {}

  if (!name.trim()) {
    errors.name = "Name is required"
  }
  if (!machineId) {
    errors.machineId = "Pick a machine"
  }
  if (!runtime) {
    errors.runtime = "Pick an AI agent"
  }
  errors.model = validateBotModel(model, runtime, catalogModelIds)

  return errors
}

export function hasBotCreateFieldErrors(errors: BotCreateFieldErrors): boolean {
  return Boolean(errors.name || errors.machineId || errors.runtime || errors.model)
}

export function validateBotModel(
  model: string | null,
  runtime?: string,
  catalogModelIds?: readonly string[],
): string | undefined {
  if (requiresExplicitModel(runtime) && !model?.trim()) return "Choose a model before saving"
  if (model === null) return undefined
  if (model.trim().length === 0) return "Enter a model name"
  if (model.length > BOT_MODEL_NAME_MAX_LENGTH) return `Model name must be ${BOT_MODEL_NAME_MAX_LENGTH} characters or fewer`
  return validateRuntimeModelFormat(runtime, model, catalogModelIds)
}
