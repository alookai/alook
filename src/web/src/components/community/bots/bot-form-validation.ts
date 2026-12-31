import * as m from "#paraglide/messages"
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
    errors.name = m.community_bots_form_name_required()
  }
  if (!machineId) {
    errors.machineId = m.community_bots_form_machine_required()
  }
  if (!runtime) {
    errors.runtime = m.community_bots_form_runtime_required()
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
  if (requiresExplicitModel(runtime) && !model?.trim()) {
    return m.community_bots_form_model_required()
  }
  if (model === null) return undefined
  if (model.trim().length === 0) return m.community_bots_form_model_enter()
  if (model.length > BOT_MODEL_NAME_MAX_LENGTH) {
    return m.community_bots_form_model_max_length({ max: BOT_MODEL_NAME_MAX_LENGTH })
  }
  return validateRuntimeModelFormat(runtime, model, catalogModelIds)
}
