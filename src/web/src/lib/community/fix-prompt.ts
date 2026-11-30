export function buildRuntimeFixPrompt(input: {
  runtimeLabel: string
  runtimeId?: string | null
  machineName?: string | null
  error?: string | null
}): string {
  const location = input.machineName ? ` on ${input.machineName}` : " on this computer"
  const runtimeId = input.runtimeId?.trim() || null
  const target = runtimeId ? `${input.runtimeLabel} (${runtimeId})` : input.runtimeLabel
  const probeCommand = runtimeId
    ? `npx --yes @alook/daemon@latest daemon probe --backend ${runtimeId}`
    : `npx --yes @alook/daemon@latest daemon probe`
  const lines = [
    `Help me fix ${target}${location} so Alook can use it.`,
    `Alook agent guide: https://alook.ai/agent.md`,
    `1. Check whether ${input.runtimeLabel} is installed, on my login shell PATH, and signed in, then fix any missing setup.`,
    `2. Verify the Alook connector can detect it: run \`${probeCommand}\` and confirm status is "healthy" (if your installed CLI does not support \`daemon probe\` yet, verify ${input.runtimeLabel} runs in a fresh login shell).`,
    `3. Restart the Alook connector if needed (see https://alook.ai/agent.md or run \`npx --yes @alook/daemon@latest daemon list\`).`,
  ]
  if (input.error?.trim()) {
    lines.push(`Reported error: ${input.error.trim()}`)
  }
  return lines.join("\n")
}

export function buildPairMachineAgentPrompt(command: string, isReconnect: boolean): string {
  return [
    isReconnect
      ? "Run this Alook connector command on this computer to reconnect it to Alook:"
      : "Run this Alook connector command on this computer to connect it to Alook:",
    command,
    "Alook agent guide: https://alook.ai/agent.md",
    "Keep the pairing key private. Let me know once the connector is online.",
  ].join("\n")
}
