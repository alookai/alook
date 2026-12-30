import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderQuotaObservation } from "../../contract.js";
import {
  createLineStdoutHandler, runBoundedDiscoveryProcess,
  type DiscoveryProcessControl, type DiscoveryProcessDependencies,
} from "../../internal/discovery-process.js";
import { spawnAgentProcess, supervisedProcessTimeoutMs } from "../../internal/kill-tree.js";
import { resolveSpawnSpec, scrubbedProbeEnv, type ProbeDeps } from "../../internal/probe.js";
import { quotaSource, type QuotaReadOptions } from "../../internal/quota-reader.js";
import { asRecord, jsonRpcRequest, readEnvCaseInsensitive, tryParseJsonLine } from "../../internal/utils.js";
import { resolveCodexCommand, type CodexBackendId } from "./command.js";
import { codexAppServerArgs, resolveCodexHomeRootFromEnv } from "./home.js";
import {
  codexAccountFingerprint,
  getCodexQuotaScopeGeneration,
  getLiveCodexQuotaSnapshot,
  setObservedCodexAccountEmail,
} from "./normalizer.js";
import { mapCodexQuotaSnapshots } from "./telemetry.js";

export type CodexQuotaReadOptions = QuotaReadOptions & DiscoveryProcessDependencies & {
  backend?: CodexBackendId; probeDeps?: ProbeDeps;
};

async function inspectCodexAuth(codexHome: string, readCreds?: (p: string) => Promise<string>): Promise<{ kind: "oauth"; identity: string } | { kind: "api_key" | "missing" }> {
  const authPath = join(codexHome, "auth.json");
  try {
    const rec = asRecord(JSON.parse(readCreds ? await readCreds(authPath) : await readFile(authPath, "utf8")));
    const tokens = asRecord(rec?.tokens);
    const token = (typeof tokens?.access_token === "string" && tokens.access_token.trim()) || (typeof rec?.access_token === "string" && rec.access_token.trim()) || "";
    if (token) return { kind: "oauth", identity: `${typeof tokens?.account_id === "string" ? tokens.account_id : ""}\0${token}` };
    return typeof rec?.OPENAI_API_KEY === "string" && rec.OPENAI_API_KEY.trim() ? { kind: "api_key" } : { kind: "missing" };
  } catch { return { kind: "missing" }; }
}

function extractSnapshots(value: unknown): Record<string, unknown>[] {
  const rec = asRecord(value);
  if (!rec) return [];
  const byId = asRecord(rec.rateLimitsByLimitId ?? rec.rate_limits_by_limit_id);
  if (byId) {
    return Object.entries(byId).flatMap(([key, entry]) => {
      const snap = asRecord(entry);
      return snap ? [{ ...snap, limitId: typeof snap.limitId === "string" ? snap.limitId : typeof snap.limit_id === "string" ? snap.limit_id : key }] : [];
    });
  }
  const single = asRecord(rec.rateLimits ?? rec.rate_limits ?? rec);
  if (!single) return [];
  return [{ ...single, limitId: typeof single.limitId === "string" ? single.limitId : typeof single.limit_id === "string" ? single.limit_id : "codex" }];
}

const isUnauthorizedRpc = (err: Record<string, unknown> | null): boolean =>
  Boolean(err && (err.code === 401 || err.code === 403 || /\b(?:unauthorized|unauthenticated|sign[ -]?in|not logged in|401|403)\b/i.test(String(err.message ?? ""))));

export async function readCodexQuota(options: CodexQuotaReadOptions = {}): Promise<ProviderQuotaObservation | null> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const codexHome = resolveCodexHomeRootFromEnv(env, { cwd, defaultHomeDir: home });
  if (readEnvCaseInsensitive(env, "OPENAI_API_KEY") || readEnvCaseInsensitive(env, "CODEX_API_KEY")) {
    setObservedCodexAccountEmail(codexHome, null);
    return null;
  }
  const providerKey = `codex:${codexHome}`;
  const scopeGen = () => getCodexQuotaScopeGeneration(codexHome);

  const auth = await inspectCodexAuth(codexHome, options.readCredentialsFile);
  if (auth.kind === "api_key") {
    setObservedCodexAccountEmail(codexHome, null);
    return null;
  }
  if (readEnvCaseInsensitive(env, "CODEX_HOME") && auth.kind === "missing") {
    setObservedCodexAccountEmail(codexHome, null);
    return quotaSource(providerKey, `${codexHome}\0unauthorized`).error("unauthorized", false);
  }
  const liveQuota = getLiveCodexQuotaSnapshot(codexHome);
  if (liveQuota) return liveQuota;
  const command = resolveCodexCommand(options.command, { ...options.probeDeps, homeDir: home }, platform, options.backend ?? "codex-cli");
  if (!command) return null;
  const spec = resolveSpawnSpec("codex", codexAppServerArgs(env), command, { ...options.probeDeps, homeDir: home }, platform);
  let identity = auth.kind === "oauth" ? `${auth.identity}\0${scopeGen()}` : `none\0${scopeGen()}`;

  let proc;
  try { proc = (options.spawn ?? spawnAgentProcess)(spec.command, spec.args, { cwd, env: scrubbedProbeEnv(undefined, env), shell: spec.shell }); }
  catch { return null; }

  let control!: DiscoveryProcessControl<ProviderQuotaObservation | null>;
  let sawAccount = false;
  let quotaMsg: { ok: true; value: unknown } | { ok: false; err: Record<string, unknown> | null } | null = null;

  const finishUnauthorized = () => {
    setObservedCodexAccountEmail(codexHome, null);
    return control.finish(quotaSource(providerKey, `${codexHome}\0unauthorized`).error("unauthorized", false));
  };

  const finishQuota = (outcome: NonNullable<typeof quotaMsg>) => {
    if (!outcome.ok) {
      if (isUnauthorizedRpc(outcome.err)) return finishUnauthorized();
      control.finish(quotaSource(providerKey, identity).error("provider_error", true));
      return;
    }
    const mapped = mapCodexQuotaSnapshots(extractSnapshots(outcome.value), quotaSource(providerKey, identity).epoch);
    control.finish(mapped.kind === "telemetry" && mapped.name === "rate_limits" ? mapped.quota : null);
  };

  try {
    return await runBoundedDiscoveryProcess<ProviderQuotaObservation | null>({
      process: proc,
      label: "Codex quota",
      timeoutMs: options.timeoutMs ?? supervisedProcessTimeoutMs(10_000),
      outputMaxBytes: options.outputMaxBytes ?? 512 * 1024,
      stderr: "ignore", cleanupGraceMs: 100, cleanup: options.cleanup, exitEvent: "exit",
      onStdout: createLineStdoutHandler((line) => {
        const msg = asRecord(tryParseJsonLine(line));
        if (!msg) return;
        if (msg.id === 1) {
          if (msg.error) return control.finish(quotaSource(providerKey, identity).error("unavailable", true));
          control.write(jsonRpcRequest("account/read", { refreshToken: false }, 2) + "\n");
          control.write(jsonRpcRequest("account/rateLimits/read", {}, 3) + "\n");
          return;
        }
        if (msg.id === 2) {
          sawAccount = true;
          if (msg.error) {
            if (isUnauthorizedRpc(asRecord(msg.error))) return finishUnauthorized();
          } else {
            const acct = asRecord(asRecord(msg.result)?.account);
            if (!acct) return finishUnauthorized();
            setObservedCodexAccountEmail(codexHome, acct.email);
            identity = `${codexAccountFingerprint(acct)}\0${scopeGen()}`;
          }
          if (quotaMsg) finishQuota(quotaMsg);
          return;
        }
        if (msg.id === 3) {
          quotaMsg = msg.error ? { ok: false, err: asRecord(msg.error) } : { ok: true, value: msg.result ?? {} };
          if (sawAccount) finishQuota(quotaMsg);
        }
      }),
      onExit: () => {
        if (quotaMsg) return finishQuota(quotaMsg);
        control.finish(quotaSource(providerKey, identity).error("unavailable", true));
      },
      onStart: (transport) => {
        control = transport;
        control.write(jsonRpcRequest("initialize", { clientInfo: { name: "alook-agent-driver-quota", version: "0.1.0" }, capabilities: { experimentalApi: true } }, 1) + "\n");
      },
    });
  } catch { return quotaSource(providerKey, identity).error("unavailable", true); }
}
