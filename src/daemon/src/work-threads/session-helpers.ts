import { randomUUID } from "node:crypto";
import {
  BUILTIN_BACKEND_IDS,
  getBuiltinBackendCapabilities,
  type BuiltinBackendId,
  type BuiltinBackendSpecs,
  type OpenSessionInput,
  type OpenSessionResult,
} from "@alook/agent-driver";
import { createBuiltinAgentDriverSdk, createDefaultAgentDriverHost, type AgentDriverHost } from "@alook/agent-driver/host";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import {
  WORK_ERROR_MAX_LENGTH,
  truncateUtf8,
  type LocalBridgeWorkFrame,
  type WorkAttachmentRef,
  type WorkLiveTurnSnapshot,
  type WorkPendingInput,
  type WorkSessionPhase,
  type WorkSessionUsage,
  type WorkTurnSender,
  type WorkTurnTerminalStatus,
} from "@alook/shared/community-cli-contract";
import type { CredentialBroker } from "../credentials/index.js";
import { applyAccountEnvToBase, stripEnvKeysCaseInsensitive } from "../accounts/account-env.js";
import { injectSystemProxyEnv, mergeNoProxyEnv } from "../daemon/system-proxy.js";
import type { AccountEnvPatch, ResolveAccountEnvFn } from "../accounts/account-store.js";
import { readPathEnv, sanitizeChildEnv } from "@alook/shared/child-env";
import { toAgentBackendSelection } from "../runtime-config.js";
import type { TurnStreamBridge } from "./turn-bridge.js";
import type { SubagentTracker } from "./turn-telemetry.js";

const CLAUDE_WORK_DISALLOWED_TOOLS = "ScheduleWakeup,CronCreate,CronList,CronDelete";
const MAX_PENDING_INPUTS_PER_TURN = 32;

export interface WorkSessionSpec {
  runtime: BuiltinBackendId;
  cwd: string;
  model: string | null;
  effort: string | null;
  customSystemPrompt: string | null;
  systemPromptAppend: string;
}

export interface PendingWorkInputState {
  payload: WorkPendingInput;
  source: "driver" | "tool";
  callId?: string;
  toolName?: string;
}

export interface PendingWorkStartMeta {
  turnId: string;
  runtime: string;
  model: string | null;
  effort: string | null;
  startedAt: string;
  startedAtMs: number;
}

export interface WorkTurnRuntimeView {
  turnId: string;
  startedAt: string;
  bridge: TurnStreamBridge;
  sessionPhase: WorkSessionPhase;
  compacting: boolean;
  pendingInputs: PendingWorkInputState[];
  usage: WorkSessionUsage | null;
  subagents: SubagentTracker;
}

export interface WorkThreadRuntimeView {
  readonly channelId: string;
  readonly session: {
    respondToInput?: (input: { requestId: string }) => Promise<unknown>;
  };
  spec: WorkSessionSpec;
  externalSessionId: string | null;
  resolvedModel: string | null;
  gitBranch: string | null;
  activeTurn: WorkTurnRuntimeView | null;
}

export interface WorkThreadCliCredential {
  broker: CredentialBroker;
  proxyUrl: string;
  machineKey: string;
  agentCliPath?: string;
}

export const isBuiltinBackendId = (v: string): v is BuiltinBackendId =>
  (BUILTIN_BACKEND_IDS as readonly string[]).includes(v);

export const normalizeEffort = (b: BuiltinBackendId, raw: string | null): string | null =>
  raw?.trim() && getBuiltinBackendCapabilities(b).reasoningEffort ? raw.trim().slice(0, 32) : null;

export const clampModelId = (raw: string | null | undefined): string | null =>
  raw?.trim().slice(0, 128) || null;

export const validSessionId = (raw: string | null | undefined): string | null => {
  const t = raw?.trim();
  return t && t.length <= 256 ? t : null;
};

export function formatWorkPrompt(
  prompt: string,
  attachments?: readonly WorkAttachmentRef[],
  sender?: WorkTurnSender,
): string {
  let body = prompt;
  if (attachments?.length) {
    const block = `[Attached files]\n${attachments.map((a) => `- id=${a.id} filename=${JSON.stringify(a.filename)} (${a.contentType}, ${a.size} bytes) — download: \`$ALOOK_CLI message attachment download --id ${a.id} --out <path>\``).join("\n")}`;
    body = prompt.trim() ? `${prompt}\n\n${block}` : block;
  }
  if (!sender) return body;
  const cleaned = sender.handle.replace(/[\r\n]+/g, " ").trim();
  const handle = cleaned ? (cleaned.startsWith("@") ? cleaned : `@${cleaned}`) : "";
  const prefix = sender.role === "owner"
    ? `[Owner${handle ? ` ${handle}` : ""}]`
    : `[Bot${handle ? ` ${handle}` : ""} — NOT the owner]`;
  return body ? `${prefix}\n${body}` : prefix;
}

export function createWorkDriverHost(
  channelId: string,
  cli?: WorkThreadCliCredential,
  accountPatch?: AccountEnvPatch,
  backend?: BuiltinBackendId,
): AgentDriverHost {
  const mirrorSocksToHttp = backend === "agy" || accountPatch?.pool === "agy";
  const rawBase = sanitizeChildEnv(process.env);
  if (!cli) {
    const templateEnv = accountPatch ? applyAccountEnvToBase(rawBase, accountPatch) : rawBase;
    return {
      async prepareExecution(input) {
        const execEnv = { ...templateEnv };
        await injectSystemProxyEnv(execEnv, process.platform, { mirrorSocksToHttp });
        return createDefaultAgentDriverHost({ environment: execEnv }).prepareExecution(input);
      },
      onRawOutput() {}, now: () => Date.now(), createId: () => randomUUID(),
    };
  }
  const templateBase = { ...rawBase };
  if (accountPatch) {
    stripEnvKeysCaseInsensitive(templateBase, [...accountPatch.stripKeys, ...Object.keys(accountPatch.env)], accountPatch.stripPrefixes);
  }
  const hostStatic = accountPatch ? { ...accountPatch.env } : {};
  return {
    async prepareExecution() {
      const execBase = { ...templateBase };
      await injectSystemProxyEnv(execBase, process.platform, { mirrorSocksToHttp });
      const mergedNoProxy = mergeNoProxyEnv(execBase.NO_PROXY, execBase.no_proxy, process.env.NO_PROXY, process.env.no_proxy);
      if (process.platform !== "win32" && "no_proxy" in execBase) execBase.no_proxy = mergedNoProxy;
      const reg = cli.broker.mintWorkThread(channelId, cli.machineKey);
      return {
        ok: true,
        resource: {
          ...(cli.agentCliPath ? { executablePath: cli.agentCliPath } : {}),
          environmentLayers: {
            base: execBase, hostStatic, identityProtected: {}, runtimeProtected: {},
            platformProtected: { ...(cli.agentCliPath ? { ALOOK_CLI: cli.agentCliPath } : {}), ALOOK_WORK_THREAD_ID: channelId },
            networkProtected: {
              NO_PROXY: mergedNoProxy,
              PATH: readPathEnv(process.env),
            },
            credentialSensitive: { ALOOK_PROXY_URL: cli.proxyUrl, ALOOK_PROXY_TOKEN_FILE: reg.voucherFile },
          },
          async release() { cli.broker.revoke(reg.voucher); },
        },
      };
    },
    onRawOutput() {}, now: () => Date.now(), createId: () => randomUUID(),
  };
}

export function addMapSet(map: Map<string, Set<string>>, key: string, val: string): void {
  let set = map.get(key);
  if (!set) { set = new Set(); map.set(key, set); }
  set.add(val);
}

export function deleteMapSet(map: Map<string, Set<string>>, key: string, val: string): boolean {
  const set = map.get(key);
  if (!set) return false;
  const removed = set.delete(val);
  if (set.size === 0) map.delete(key);
  return removed;
}

export async function openWorkDriverSession(args: {
  channelId: string;
  spec: WorkSessionSpec;
  resumeSessionId?: string;
  cliCredential?: WorkThreadCliCredential;
  resolveAccountEnv?: ResolveAccountEnvFn;
  onAccountResolved?: (accountId: string | null) => void;
  openSession?: (input: OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>) => Promise<OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>>;
}): Promise<OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>> {
  const selected = toAgentBackendSelection(makeRuntimeConfig({
    runtime: args.spec.runtime,
    model: resolveModelConfig(args.spec.model),
    reasoningEffort: args.spec.effort ?? undefined,
    ...(args.spec.runtime === "claude" ? { disallowedTools: CLAUDE_WORK_DISALLOWED_TOOLS } : {}),
  }));
  const accountPatch = args.resolveAccountEnv?.(selected.backend, { hasCustomEndpoint: false });
  args.onAccountResolved?.(accountPatch?.accountId ?? null);
  const openInput: OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId> = {
    backend: selected.backend,
    launch: {
      workingDirectory: args.spec.cwd,
      instructions: { format: "markdown", content: args.spec.systemPromptAppend, delivery: "append_only" },
      resumeSessionId: args.resumeSessionId,
      launchId: `work_${args.channelId}_${randomUUID().slice(0, 8)}`,
      streamDeltas: true,
    },
    config: selected.config as never,
  };
  return args.openSession
    ? await args.openSession(openInput)
    : (await createBuiltinAgentDriverSdk({ host: createWorkDriverHost(args.channelId, args.cliCredential, accountPatch, selected.backend) }).open(openInput as never)) as OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>;
}

export function buildWorkLiveSnapshot(entry: WorkThreadRuntimeView, turn: WorkTurnRuntimeView): WorkLiveTurnSnapshot {
  const snap = turn.bridge.snapshot();
  const subagents = turn.subagents.list();
  return {
    channelId: entry.channelId.slice(0, 128),
    turnId: turn.turnId.slice(0, 128),
    runtime: entry.spec.runtime.slice(0, 64),
    model: clampModelId(entry.resolvedModel ?? entry.spec.model),
    effort: entry.spec.effort?.slice(0, 32) || null,
    streamSeq: snap.streamSeq,
    blocks: snap.blocks,
    startedAt: turn.startedAt,
    pendingInput: turn.pendingInputs[0]?.payload ?? null,
    sessionPhase: turn.sessionPhase,
    ...(turn.usage ? { usage: turn.usage } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
  };
}

export function buildWorkPendingSnapshot(channelId: string, meta: PendingWorkStartMeta): WorkLiveTurnSnapshot {
  return {
    channelId: channelId.slice(0, 128),
    turnId: meta.turnId.slice(0, 128),
    runtime: meta.runtime.slice(0, 64),
    model: meta.model,
    effort: meta.effort,
    streamSeq: -1,
    blocks: [],
    startedAt: meta.startedAt,
    pendingInput: null,
    sessionPhase: "starting",
  };
}

export function buildWorkSessionMetaFrame(
  entry: WorkThreadRuntimeView,
  turnId: string,
): Extract<LocalBridgeWorkFrame, { type: "work:session" }> | null {
  const sid = validSessionId(entry.externalSessionId);
  const model = clampModelId(entry.resolvedModel);
  const effort = entry.spec.effort?.slice(0, 32) || null;
  const turn = entry.activeTurn?.turnId === turnId ? entry.activeTurn : null;
  const subagents = turn ? turn.subagents.list() : [];
  if (!sid && !model && !effort && entry.gitBranch === null && !turn?.sessionPhase && !turn?.usage && subagents.length === 0) return null;
  return {
    type: "work:session",
    channelId: entry.channelId.slice(0, 128),
    turnId: turnId.slice(0, 128),
    gitBranch: entry.gitBranch,
    ...(sid ? { externalSessionId: sid } : {}),
    ...(model ? { resolvedModel: model } : {}),
    ...(effort ? { resolvedEffort: effort } : {}),
    ...(turn?.sessionPhase ? { sessionPhase: turn.sessionPhase } : {}),
    ...(turn?.usage ? { usage: turn.usage } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
  };
}

export function buildEmptyWorkDoneFrame(
  channelId: string,
  turnId: string,
  status: WorkTurnTerminalStatus,
  extra?: { error?: string; entry?: WorkThreadRuntimeView; durationMs?: number },
): Extract<LocalBridgeWorkFrame, { type: "work:turn_done" }> {
  const e = extra?.entry;
  const sid = validSessionId(e?.externalSessionId);
  const model = clampModelId(e?.resolvedModel);
  const effort = e?.spec.effort?.slice(0, 32) || null;
  const durationMs =
    extra?.durationMs !== undefined && Number.isFinite(extra.durationMs)
      ? Math.min(86_400_000, Math.max(0, Math.round(extra.durationMs)))
      : undefined;
  return {
    type: "work:turn_done",
    channelId,
    turnId,
    status,
    blocks: [],
    finalText: "",
    ...(sid ? { externalSessionId: sid } : {}),
    ...(model ? { resolvedModel: model } : {}),
    ...(effort ? { resolvedEffort: effort } : {}),
    ...(e ? { gitBranch: e.gitBranch } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(extra?.error ? { error: truncateUtf8(extra.error, WORK_ERROR_MAX_LENGTH) } : {}),
  };
}

export function enqueueWorkPendingInput(
  entry: WorkThreadRuntimeView,
  turn: WorkTurnRuntimeView,
  item: PendingWorkInputState,
  emit: (frame: LocalBridgeWorkFrame) => void,
): void {
  if (turn.pendingInputs.some((existing) => existing.payload.requestId === item.payload.requestId)) return;
  if (turn.pendingInputs.length >= MAX_PENDING_INPUTS_PER_TURN) {
    if (item.source === "driver") {
      void entry.session.respondToInput?.({ requestId: item.payload.requestId }).catch(() => {});
    }
    return;
  }
  turn.pendingInputs.push(item);
  if (turn.pendingInputs.length === 1) {
    turn.sessionPhase = "waiting_input";
    emit({
      type: "work:waiting_input",
      channelId: entry.channelId.slice(0, 128),
      turnId: turn.turnId.slice(0, 128),
      pendingInput: item.payload,
    });
  }
}

export function removeWorkPendingInput(
  entry: WorkThreadRuntimeView,
  turn: WorkTurnRuntimeView,
  predicate: (item: PendingWorkInputState) => boolean,
  emitFrame: boolean,
  emit: (frame: LocalBridgeWorkFrame) => void,
  emitSessionMeta: () => void,
): PendingWorkInputState | null {
  const idx = turn.pendingInputs.findIndex(predicate);
  if (idx < 0) return null;
  const [removed] = turn.pendingInputs.splice(idx, 1);
  if (idx === 0) {
    const nextHead = turn.pendingInputs[0]?.payload ?? null;
    turn.sessionPhase = nextHead ? "waiting_input" : turn.compacting ? "compacting" : "running";
    if (emitFrame) {
      emit({
        type: "work:waiting_input",
        channelId: entry.channelId.slice(0, 128),
        turnId: turn.turnId.slice(0, 128),
        pendingInput: nextHead,
      });
      if (!nextHead && turn.compacting) emitSessionMeta();
    }
  }
  return removed ?? null;
}

export function cancelAllWorkPendingInputs(
  entry: WorkThreadRuntimeView,
  turn: WorkTurnRuntimeView,
  emitClear: boolean,
  emit: (frame: LocalBridgeWorkFrame) => void,
): void {
  if (turn.pendingInputs.length === 0) return;
  const items = turn.pendingInputs.splice(0);
  turn.sessionPhase = turn.compacting ? "compacting" : "running";
  for (const item of items) {
    if (item.source === "driver") {
      void entry.session.respondToInput?.({ requestId: item.payload.requestId }).catch(() => {});
    }
  }
  if (emitClear) {
    emit({
      type: "work:waiting_input",
      channelId: entry.channelId.slice(0, 128),
      turnId: turn.turnId.slice(0, 128),
      pendingInput: null,
    });
  }
}
