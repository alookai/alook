import type { ApiRequestOptions } from "@/lib/api/client"
import type {
  OnboardingInitializedBot,
  OnboardingInitializationCheckpoint,
  OnboardingInitializationResult,
  OnboardingInitializationStep,
} from "@/lib/community/models/onboarding"
export type {
  OnboardingInitializationCheckpoint,
  OnboardingInitializationResult,
  OnboardingInitializationStep,
} from "@/lib/community/models/onboarding"
import { randomBeamAvatar } from "@/lib/avatar/seed-url"
import { randomBotName } from "@/lib/community/bots/bot-random-name"
import { requiresExplicitModel } from "@alook/shared"

export const ONBOARDING_INITIALIZATION_STEPS = [
  "creating-butler",
  "opening-dm",
  "waking-butler",
] as const satisfies readonly OnboardingInitializationStep[]

export const ONBOARDING_INITIALIZATION_LABEL: Record<OnboardingInitializationStep, string> = {
  "creating-butler": "Creating your butler",
  "opening-dm": "Opening your private chat",
  "waking-butler": "Waking your butler",
}

export const MANUAL_BUTLER_BIO =
  "Your personal Alook butler — helps coordinate your work, add specialist bots, and set up shared workspaces."

export const MANUAL_BUTLER_WAKE_PROMPT =
  "I just set you up as my first Alook butler. Look around my recent local work on this machine to gather context (or ask me one quick question if nothing is obvious), then skip any intro chatter and suggest the single highest-leverage way Alook's core strengths (parallel specialist bots running asynchronously, stepping away from the terminal to follow up from browser or phone, recurring schedules, or a shared workspace once multi-bot collaboration helps) can lighten my current work — with a quick 1-click choice to start. You can propose new specialist bots or a shared server for me to approve if needed."

export type OnboardingBotCreateResponse = {
  bot: {
    id: string
    name?: string
    discriminator?: string
    image?: string | null
    avatarVersion: number
  }
}

type DmCreateResponse = {
  conversation: {
    id: string
  }
}

export async function initializeCommunityOnboarding({
  machineId,
  runtime,
  model,
  checkpoint = {},
  onCheckpoint,
  onProgress,
  services,
}: {
  machineId: string
  runtime: string
  model?: string | null
  checkpoint?: OnboardingInitializationCheckpoint
  onCheckpoint?: (checkpoint: OnboardingInitializationCheckpoint) => void
  onProgress?: (step: OnboardingInitializationStep) => void
  services: {
    request: <T>(path: string, options?: ApiRequestOptions) => Promise<T>
    publishBot: (bot: OnboardingBotCreateResponse["bot"], requested: { name: string; image: string }) => void | Promise<void>
    assert: () => void
  }
}): Promise<OnboardingInitializationResult> {
  services.assert()
  if (requiresExplicitModel(runtime) && !model?.trim()) throw new Error("Choose a model before saving")
  let progress = checkpoint
  const save = (next: OnboardingInitializationCheckpoint) => {
    services.assert()
    progress = { ...progress, ...next }
    onCheckpoint?.(progress)
  }

  onProgress?.("creating-butler")
  if (!progress.bot?.id) {
    const name = randomBotName()
    const image = randomBeamAvatar()
    const created = await services.request<OnboardingBotCreateResponse>("/api/community/bots", {
      method: "POST",
      body: JSON.stringify({
        name,
        description: MANUAL_BUTLER_BIO,
        machineId,
        runtime,
        ...(model ? { model } : {}),
        image,
        greet: false,
      }),
    })
    services.assert()
    if (!created.bot.id) throw new Error("Setup progress could not be restored")
    await services.publishBot(created.bot, { name, image })
    const bot: OnboardingInitializedBot = {
      id: created.bot.id,
      name: created.bot.name ?? name,
      discriminator: created.bot.discriminator,
    }
    save({ bot })
  }

  const bot = progress.bot
  if (!bot?.id) throw new Error("Setup progress could not be restored")

  onProgress?.("opening-dm")
  if (!progress.dmChannelId) {
    const createdDm = await services.request<DmCreateResponse>("/api/community/channels", {
      method: "POST",
      body: JSON.stringify({ type: "dm", userId: bot.id }),
    })
    services.assert()
    if (!createdDm.conversation?.id) throw new Error("Could not open chat with your butler")
    save({ dmChannelId: createdDm.conversation.id })
  }

  const { dmChannelId } = progress
  if (!dmChannelId) throw new Error("Could not open chat with your butler")

  onProgress?.("waking-butler")
  if (!progress.wakeSent) {
    await services.request(`/api/community/channels/${dmChannelId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        content: MANUAL_BUTLER_WAKE_PROMPT,
        nonce: `onboard-butler-wake:${bot.id}`,
      }),
    })
    save({ wakeSent: true })
  }

  services.assert()
  return {
    dmChannelId,
    botId: bot.id,
    botName: bot.name ?? "Your butler",
  }
}
