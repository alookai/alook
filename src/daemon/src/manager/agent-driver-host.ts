import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import type {
  AgentDriverHost,
  AgentMessage,
  DeliveryBatchPreparationContext,
  PrepareExecutionInput,
  PreparedExecutionResource,
} from "@alook/agent-driver/host";
import type { HostLaunchContext } from "./host-context.js";
import { hasCustomEndpointProvider, stripEnvKeysCaseInsensitive } from "../accounts/account-env.js";
import { AccountStoreError } from "../accounts/account-store.js";
import { injectSystemProxyEnv, mergeNoProxyEnv } from "../daemon/system-proxy.js";
import { buildGitIdentityEnv, readHostGitIdentity } from "../drivers/git-identity-env.js";
import { AGENT_CLI_MISSING_CODE, AGENT_CLI_MISSING_MESSAGE, resolveAlookCliPathWithFallback } from "../discovery.js";
import { readPathEnv, sanitizeChildEnv } from "@alook/shared/child-env";

function runtimeEnvironment(ctx: HostLaunchContext): Record<string, string | undefined> {
  const runtime = ctx.config.runtimeContext;
  const workspacePath = runtime?.workspacePath || ctx.workingDirectory || undefined;
  if (!runtime) return workspacePath ? { ALOOK_WORKSPACE_PATH: workspacePath } : {};
  return {
    ALOOK_AGENT_ID: runtime.agentId,
    ALOOK_SERVER_ID: runtime.serverId,
    ALOOK_COMPUTER_ID: runtime.computerId,
    ALOOK_COMPUTER_NAME: runtime.computerName,
    ALOOK_HOSTNAME: runtime.hostname,
    ALOOK_OS: runtime.os,
    ALOOK_DAEMON_VERSION: runtime.daemonVersion,
    ALOOK_WORKSPACE_PATH: workspacePath,
  };
}

export function createDaemonAgentDriverHost(
  ctx: HostLaunchContext,
  onRawLine?: (line: string) => void,
  onRawStderr?: (text: string) => void,
  prepareDeliveryBatch?: (
    messages: readonly AgentMessage[],
    context?: DeliveryBatchPreparationContext,
  ) => Promise<readonly AgentMessage[]>,
): AgentDriverHost {
  return {
    async prepareExecution(input?: PrepareExecutionInput) {
      const handoff = ctx.credentialProxy;
      if (!handoff) {
        return {
          ok: false,
          error: {
            category: "configuration" as const,
            code: "credential_proxy_required",
            message: "Daemon launches require a credential proxy handoff",
            retryable: false,
          },
        };
      }
      if (!Array.isArray(handoff.capabilities) || handoff.capabilities.some((item) => item.includes(","))) {
        return {
          ok: false,
          error: {
            category: "configuration" as const,
            code: "invalid_capabilities",
            message: "Credential capabilities must be comma-free string tokens",
            retryable: false,
          },
        };
      }
      const cliPath = ctx.agentCliPath ? resolveAlookCliPathWithFallback(ctx.agentCliPath) : undefined;
      if (!cliPath) {
        const missing = Boolean(ctx.agentCliPath);
        return {
          ok: false,
          error: {
            category: "configuration" as const,
            code: missing ? AGENT_CLI_MISSING_CODE : "agent_cli_required",
            message: missing ? AGENT_CLI_MISSING_MESSAGE : "Daemon launches require a resolvable agent CLI path",
            retryable: false,
          },
        };
      }
      if (cliPath !== ctx.agentCliPath) ctx.onAgentCliPathHealed?.(cliPath);
      const baseEnv = sanitizeChildEnv(process.env);
      const hasCustomEndpoint = hasCustomEndpointProvider(ctx.config.runtimeConfig);
      const backend = (input?.backend ?? ctx.config.runtimeConfig?.runtime) as BuiltinBackendId | undefined;
      let accountPatch: ReturnType<NonNullable<HostLaunchContext["resolveAccountEnv"]>> | null = null;
      if (backend && ctx.resolveAccountEnv) {
        try {
          accountPatch = ctx.resolveAccountEnv(backend, {
            hasCustomEndpoint,
            ...(ctx.config.runtimeConfig?.envVars ? { userEnv: ctx.config.runtimeConfig.envVars } : {}),
          });
        } catch (err) {
          if (err instanceof AccountStoreError) {
            return {
              ok: false,
              error: {
                category: "configuration" as const,
                code: err.code,
                message: err.message,
                retryable: false,
              },
            };
          }
          throw err;
        }
      }
      const registration = handoff.preMintedVoucher ?? (() => {
        handoff.broker.revokeAgent(ctx.agentId);
        return handoff.broker.mint(
          ctx.agentId,
          ctx.launchId ?? "default",
          handoff.capabilities,
          handoff.runnerKey,
        );
      })();
      const ownsVoucherLifecycle = !handoff.preMintedVoucher;
      if (accountPatch) {
        stripEnvKeysCaseInsensitive(baseEnv, [...accountPatch.stripKeys, ...Object.keys(accountPatch.env)], accountPatch.stripPrefixes);
      }
      await injectSystemProxyEnv(baseEnv, process.platform, { mirrorSocksToHttp: backend === "agy" });
      const mergedNoProxy = mergeNoProxyEnv(baseEnv.NO_PROXY, baseEnv.no_proxy, process.env.NO_PROXY, process.env.no_proxy);
      if (process.platform !== "win32" && "no_proxy" in baseEnv) baseEnv.no_proxy = mergedNoProxy;
      const resource: PreparedExecutionResource = {
        executablePath: cliPath,
        environmentLayers: {
          base: baseEnv,
          hostStatic: accountPatch ? { ...accountPatch.env } : {},
          identityProtected: buildGitIdentityEnv({
            agentName: ctx.config.agentName,
            discriminator: ctx.config.agentDiscriminator,
            hostUser: readHostGitIdentity() ?? undefined,
          }),
          platformProtected: {
            ALOOK_HOME: process.env.ALOOK_HOME ?? join(homedir(), ".alook"),
            ALOOK_ID: ctx.agentId,
            ALOOK_CLI: cliPath,
            ALOOK_SERVER_URL: ctx.config.serverUrl,
            ALOOK_ACTIVE_CAPABILITIES: registration.capabilities.join(","),
            ALOOK_LAUNCH_ID: ctx.launchId,
            ALOOK_TRACE_DIR: ctx.cliTransportTraceDir,
          },
          runtimeProtected: runtimeEnvironment(ctx),
          networkProtected: {
            NO_PROXY: mergedNoProxy,
            PATH: readPathEnv(process.env),
          },
          credentialSensitive: {
            ALOOK_PROXY_URL: handoff.proxyUrl,
            ALOOK_PROXY_TOKEN_FILE: registration.voucherFile,
          },
        },
        async release() {
          if (ownsVoucherLifecycle) {
            handoff.broker.revoke(registration.voucher);
          }
        },
      };
      return { ok: true, resource };
    },
    ...(prepareDeliveryBatch ? { prepareDeliveryBatch } : {}),
    onRawOutput(event) {
      if (event.stream === "stdout") onRawLine?.(event.text);
      else onRawStderr?.(event.text);
    },
    now: () => Date.now(),
    createId: () => randomUUID(),
  };
}
