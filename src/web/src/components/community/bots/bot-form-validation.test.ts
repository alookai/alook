import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { BOT_MODEL_NAME_MAX_LENGTH } from "@alook/shared"
import { afterEach, describe, expect, it } from "vitest"
import {
  hasBotCreateFieldErrors,
  validateBotCreateFields,
  validateBotModel,
} from "./bot-form-validation"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("bot-form-validation", () => {
  it("validates required bot creation fields and model bounds in English and zh-CN", () => {
    const emptyErrors = validateBotCreateFields({
      name: "   ",
      machineId: "",
      runtime: "",
      model: "   ",
    })
    expect(hasBotCreateFieldErrors(emptyErrors)).toBe(true)
    expect(emptyErrors).toEqual({
      name: m.community_bots_form_name_required(),
      machineId: m.community_bots_form_machine_required(),
      runtime: m.community_bots_form_runtime_required(),
      model: m.community_bots_form_model_enter(),
    })

    expect(validateBotModel(null, "opencode")).toBe(m.community_bots_form_model_required())
    expect(validateBotModel("a".repeat(BOT_MODEL_NAME_MAX_LENGTH + 1), "claude")).toBe(
      m.community_bots_form_model_max_length({ max: BOT_MODEL_NAME_MAX_LENGTH }),
    )
    expect(validateBotModel(null, "claude")).toBeUndefined()

    setLocale("zh-CN", { reload: false })
    const zhErrors = validateBotCreateFields({
      name: "",
      machineId: "",
      runtime: "",
      model: "",
    })
    expect(zhErrors.name).toBe(m.community_bots_form_name_required())
    expect(zhErrors.machineId).toBe(m.community_bots_form_machine_required())
    expect(zhErrors.runtime).toBe(m.community_bots_form_runtime_required())
    expect(zhErrors.model).toBe(m.community_bots_form_model_enter())
    expect(zhErrors.name).not.toBe("Name is required")
    expect(validateBotModel(null, "opencode")).toBe(m.community_bots_form_model_required())
    expect(validateBotModel("a".repeat(BOT_MODEL_NAME_MAX_LENGTH + 1), "claude")).toBe(
      m.community_bots_form_model_max_length({ max: BOT_MODEL_NAME_MAX_LENGTH }),
    )
  })
})
