export type OnboardingInitializationStep = "creating-butler" | "opening-dm" | "waking-butler"

export type OnboardingInitializedBot = {
  id: string
  name?: string
  discriminator?: string
}

export type OnboardingInitializationResult = {
  dmChannelId: string
  botId: string
  botName: string
}

export type OnboardingInitializationCheckpoint = {
  bot?: OnboardingInitializedBot
  dmChannelId?: string
  wakeSent?: boolean
}

export type OnboardingInitializationProtocol = {
  checkpoint: OnboardingInitializationCheckpoint
  step: OnboardingInitializationStep
  result: OnboardingInitializationResult | null
  pendingDestination: string | null
}
