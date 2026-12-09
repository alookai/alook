import { channelBroadcast300Scenario } from './channel-broadcast-300.mjs'

const SCENARIOS = new Map([
  [channelBroadcast300Scenario.id, channelBroadcast300Scenario],
])

export function listLoadScenarios() {
  return [...SCENARIOS.keys()]
}

export function resolveLoadScenario(name = 'channel-broadcast-300') {
  const scenario = SCENARIOS.get(name)
  if (!scenario) {
    throw new Error(`Unknown load scenario "${name}"; available: ${listLoadScenarios().join(', ')}`)
  }
  return scenario
}
