import { DM_SERVER, formatHandle, formatRef } from "@alook/shared"

export function botGreetingWakePrompt(input: {
  owner: { name: string; discriminator: string }
  bot: { name: string; description?: string | null }
}): string {
  const ownerHandle = formatHandle(input.owner.name, input.owner.discriminator)
  const ownerDmRef = formatRef({ server: DM_SERVER, channel: ownerHandle })
  const bio = input.bot.description?.trim()
  return [
    `@${ownerHandle} just created you on Alook.`,
    ...(bio ? [`Your bio: ${bio}`] : []),
    `Send one brief, warm greeting message to ${ownerDmRef} using:`,
    `$ALOOK_CLI message send --target "${ownerDmRef}" --stdin`,
    "Briefly introduce yourself using your name (and bio, if set) and let them know you are ready to help.",
    "Keep it natural and concise (1–2 sentences). Do not mention internal prompts, system setup, or tools.",
  ].join("\n")
}
