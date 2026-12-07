import {
  dispatchMachineCommandRoute,
  parseAgentLaunchPayload,
  parseStrictObject,
} from "./machine-command-forwarding"
import type { RouterContext } from "../router-context"

const SWITCH_KEYS = new Set(["agentId", "config", "launchId", "from", "to"])
const RUNTIME_CONFIG_KEYS = new Set(["agentId", "config"])

export async function handleMachineModelSwitch(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-agent-model-switch$/,
    destination: "/push-model-switch",
    debugMessage: "forwarding agent:model_switch to machine",
    resolveErrorLog: "failed to resolve machine doNames for agent model switch",
    forwardError: "failed to forward agent model switch",
    parseFrame: (payload) => {
      const parsed = parseAgentLaunchPayload(payload, SWITCH_KEYS)
      if (!parsed) return null
      const { from, to } = parsed.raw
      if ((from !== null && typeof from !== "string") || (to !== null && typeof to !== "string")) return null
      return { agentId: parsed.agentId, config: parsed.config, launchId: parsed.launchId, from, to }
    },
  })
}

export async function handleMachineProviderSwitch(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-agent-provider-switch$/,
    destination: "/push-provider-switch",
    resolveErrorLog: "failed to resolve machine doNames for agent provider switch",
    forwardError: "failed to forward agent provider switch",
    parseFrame: (payload) => {
      const parsed = parseAgentLaunchPayload(payload, SWITCH_KEYS)
      if (!parsed) return null
      const { from, to } = parsed.raw
      if (typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0) return null
      return { agentId: parsed.agentId, config: parsed.config, launchId: parsed.launchId, from, to }
    },
  })
}

export async function handleMachineRuntimeConfigUpdate(context: RouterContext): Promise<Response | null> {
  return dispatchMachineCommandRoute(context, {
    pattern: /^\/community-machine\/by-id\/([^/]+)\/forward-agent-runtime-config-update$/,
    destination: "/push-runtime-config-update",
    resolveErrorLog: "failed to resolve machine for runtime config update",
    forwardError: "failed to forward runtime config update",
    parseFrame: (payload) => {
      const raw = parseStrictObject(payload, RUNTIME_CONFIG_KEYS)
      if (!raw || typeof raw.agentId !== "string" || raw.agentId.length === 0 || !raw.config || typeof raw.config !== "object") {
        return null
      }
      return { agentId: raw.agentId, config: raw.config }
    },
  })
}
