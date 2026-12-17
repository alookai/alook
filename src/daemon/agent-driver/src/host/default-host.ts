import { randomUUID } from "node:crypto";
import type {
  AgentDriverHost,
  DefaultAgentDriverHostOptions,
  PreparedExecutionResource,
} from "../contract.js";

export function createDefaultAgentDriverHost(
  options: DefaultAgentDriverHostOptions = {},
): AgentDriverHost {
  const environment: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(options.environment ?? process.env).filter(([k, v]) => v !== undefined && !/^(?:ALOOK_.*|NPM_CONFIG_PACKAGE)$/i.test(k)),
  );
  return {
    async prepareExecution() {
      const resource: PreparedExecutionResource = {
        environmentLayers: {
          base: environment,
          hostStatic: {},
          identityProtected: {},
          platformProtected: {},
          runtimeProtected: {},
          networkProtected: {},
          credentialSensitive: {},
        },
        async release() {},
      };
      return { ok: true, resource };
    },
    onRawOutput(event) {
      options.onRawOutput?.(event);
    },
    now: () => Date.now(),
    createId: () => randomUUID(),
  };
}
