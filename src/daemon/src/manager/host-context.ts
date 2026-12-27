import type { CredentialBroker, VoucherRegistration } from "../credentials/index.js";
import type { AccountEnvPatch, ResolveAccountEnvFn } from "../accounts/account-store.js";
import type { RuntimeConfig } from "../runtime-config.js";

export interface CredentialProxyHandoff {
  broker: CredentialBroker;
  proxyUrl: string;
  runnerKey: string;
  capabilities: string[];
  preMintedVoucher?: VoucherRegistration;
}

export interface RuntimeContext {
  agentId: string;
  serverId: string;
  computerId: string;
  computerName: string;
  hostname: string;
  os: string;
  daemonVersion: string;
  workspacePath: string;
}

export interface HostLaunchConfig {
  sessionId?: string;
  authToken?: string;
  serverUrl?: string;
  runtimeConfig?: RuntimeConfig;
  description?: string;
  runtimeContext?: RuntimeContext;
  agentName?: string;
  agentDiscriminator?: string;
  agentHandle?: string;
  ownerHandle?: string;
}

export interface HostLaunchContext {
  agentId: string;
  launchId?: string;
  workingDirectory: string;
  standingPrompt: string;
  prompt: string;
  agentCliPath?: string;
  daemonApiKey?: string;
  cliTransportTraceDir?: string;
  credentialProxy?: CredentialProxyHandoff;
  resolveAccountEnv?: ResolveAccountEnvFn;
  pinnedAccountEnv?: AccountEnvPatch;
  pinnedAccountError?: { code: string; message: string };
  config: HostLaunchConfig;
}
