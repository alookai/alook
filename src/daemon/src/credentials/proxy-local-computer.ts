import type * as http from "node:http";
import type { URL } from "node:url";
import type { ComputerBatchResult, ComputerDriver, ComputerErrorCode } from "@alook/computer-driver";
import { openAndSealTunnel, type MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2eeTrustStoreError,
  tunnelErrFrame,
  type PeerKeyPinStore,
  type TunnelReplayGuard,
} from "../clones/e2ee-trust.js";
import { createDaemonComputerDriver } from "../cli/computer-driver-factory.js";
import { scanAttachmentForPii } from "../pii/attachment-filter.js";
import { PiiError } from "../pii/evaluator.js";
import { checkTextsForPii, logPiiFailure, writePiiError, type PiiLogSink, type PiiProxy } from "../pii/proxy.js";
import { MACHINE_INHERITED_PII_ID } from "../pii/store.js";
import {
  isValidLocalMachineId,
  REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES,
  REMOTE_TRANSFER_MAX_BYTES,
  REMOTE_TRANSFER_MAX_CIPHER_BYTES,
  type MachineTunnelReqFrame,
  type MachineTunnelResFrame,
} from "../server/contract.js";
import {
  collectComputerPiiTexts,
  executeHostComputerOp,
  finalizeLocalScreenshot,
  inlineRemoteScreenshots,
  isHostComputerMutationOp,
  isHostComputerOp,
  materializeRemoteScreenshotsAsync,
} from "./computer-host-ops.js";
import type { InternalRegistration } from "./credential-broker.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";
import type { RemoteTunnelClient } from "./proxy-remote-tunnel.js";
import {
  atomicWriteBinaryFile,
  deleteTransferBlobBestEffort,
  downloadAndOpenBlob,
  generateTransferKey,
  parseBlobSpec,
  readBinaryFileForTransfer,
  resolveTransferDestination,
  sanitizeTransferFilename,
  sealAndUploadBlob,
  sha256Hex,
  transferError,
  type RemoteBlobDownloadSpec,
  type RemoteBlobUploadSpec,
} from "./remote-transfer.js";

const LOCAL_COMPUTER_BODY_MAX_BYTES = 1024 * 1024;
const MAX_ACTORS = 8;

function resolveRemoteTunnelPiiSubjects(piiProxy: PiiProxy, agentId: string): string[] {
  if (!agentId || agentId === MACHINE_INHERITED_PII_ID) return [MACHINE_INHERITED_PII_ID];
  if (piiProxy.hasConfiguredPipeline && !piiProxy.hasConfiguredPipeline(agentId)) return [MACHINE_INHERITED_PII_ID];
  return [MACHINE_INHERITED_PII_ID, agentId];
}

async function scanLocalPiiResponse(
  body: unknown,
  piiProxy: PiiProxy | undefined,
  agentId: string,
  route: string,
  log?: PiiLogSink,
  onPiiError?: (error: unknown) => void,
): Promise<ComputerHttpResult | null> {
  if (!piiProxy) return null;
  const texts = collectComputerPiiTexts(body);
  if (texts.length === 0) return null;
  try {
    await checkTextsForPii(piiProxy, agentId, texts);
    return null;
  } catch (err) {
    logPiiFailure(err, { botId: agentId, route, log });
    onPiiError?.(err);
    return errorToHttpResult(err instanceof PiiError ? err : new PiiError("PII_UNAVAILABLE"));
  }
}

async function checkRemoteTunnelPiiTexts(piiProxy: PiiProxy, subjectIds: readonly string[], texts: readonly string[]): Promise<void> {
  if (texts.length === 0) return;
  for (const subjectId of subjectIds) {
    await checkTextsForPii(piiProxy, subjectId, texts);
  }
}

async function scrubRemoteTransferError(
  err: unknown,
  piiProxy: PiiProxy | undefined,
  subjectIds: readonly string[],
): Promise<ComputerHttpResult> {
  const mapped = errorToHttpResult(err);
  if (piiProxy && !(err instanceof PiiError)) {
    const texts = collectComputerPiiTexts(mapped.body);
    if (texts.length > 0) {
      try {
        await checkRemoteTunnelPiiTexts(piiProxy, subjectIds, texts);
      } catch (piiErr) {
        return errorToHttpResult(piiErr);
      }
    }
  }
  return mapped;
}

const STATUS_GROUPS: ReadonlyArray<readonly [number, readonly ComputerErrorCode[]]> = [
  [400, ["invalid_argument", "unsupported_operation"]],
  [403, ["permission_denied", "app_blocked", "security_prompt_blocked", "system_shortcut_blocked"]],
  [404, ["app_not_found", "window_not_found", "element_not_found"]],
  [408, ["action_timeout", "wait_timeout"]],
  [409, [
    "window_stale", "window_not_focused", "background_unavailable",
    "element_not_clickable", "element_not_enabled", "action_not_supported", "value_not_settable",
  ]],
  [501, ["unsupported_platform", "unsupported_capability"]],
  [503, ["helper_unavailable"]],
  [500, ["verification_failed", "screenshot_failed", "accessibility_error"]],
];

const STATUS_BY_CODE = new Map<string, number>(
  STATUS_GROUPS.flatMap(([status, codes]) => codes.map((code) => [code, status] as const)),
);

let driverModulePromise: Promise<typeof import("@alook/computer-driver")> | undefined;
const loadDriverModule = () => (driverModulePromise ??= import("@alook/computer-driver"));

export type ComputerDriverFactory = () => ComputerDriver | Promise<ComputerDriver>;
export interface ComputerStepPayload { op: string; params?: unknown }

export interface ComputerProxyController {
  execute(actorKey: string, command: ComputerStepPayload): Promise<unknown>;
  executeBatch(actorKey: string, commands: readonly ComputerStepPayload[]): Promise<ComputerBatchResult>;
  dispose(): Promise<void>;
  isInitialized(): boolean;
}

export function createLazyComputerDriverController(
  factory: ComputerDriverFactory = () => createDaemonComputerDriver(),
  maxActors = MAX_ACTORS,
): ComputerProxyController {
  const actors = new Map<string, Promise<ComputerDriver>>();
  let disposed = false;

  const disposePending = async (pending: Promise<ComputerDriver>): Promise<void> => {
    const driver = await pending.catch(() => null);
    if (driver) await driver.dispose().catch(() => undefined);
  };

  const getDriver = (actorKey: string): Promise<ComputerDriver> => {
    if (disposed) {
      return Promise.reject(Object.assign(new Error("Daemon computer driver proxy is shutting down."), { code: "helper_unavailable" }));
    }
    const existing = actors.get(actorKey);
    if (existing) {
      actors.delete(actorKey);
      actors.set(actorKey, existing);
      return existing;
    }
    const created = Promise.resolve()
      .then(() => factory())
      .then(async (driver) => {
        if (!disposed) return driver;
        await driver.dispose().catch(() => undefined);
        throw Object.assign(new Error("Daemon computer driver proxy is shutting down."), { code: "helper_unavailable" });
      })
      .catch((err) => {
        if (actors.get(actorKey) === created) actors.delete(actorKey);
        throw err;
      });
    actors.set(actorKey, created);
    while (actors.size > maxActors) {
      const oldest = actors.keys().next().value;
      if (oldest === undefined) break;
      const evicted = actors.get(oldest)!;
      actors.delete(oldest);
      void disposePending(evicted);
    }
    return created;
  };

  return {
    isInitialized: () => actors.size > 0,
    execute: async (actorKey, command) => (await getDriver(actorKey)).execute(command),
    executeBatch: async (actorKey, commands) => (await getDriver(actorKey)).executeBatch(commands),
    dispose: async () => {
      disposed = true;
      const entries = [...actors.values()];
      actors.clear();
      await Promise.allSettled(entries.map(disposePending));
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export interface ComputerHttpResult {
  status: number;
  body: Record<string, unknown>;
}

function errorToHttpResult(error: unknown): ComputerHttpResult {
  if (error instanceof PiiError) {
    return {
      status: 422,
      body: {
        error: error.message,
        code: error.code,
        ...(error.pluginId ? { pluginId: error.pluginId } : {}),
        ...(error.hint ? { hint: error.hint } : {}),
        ...(error.triggeredFilters?.length ? { triggeredFilters: error.triggeredFilters } : {}),
      },
    };
  }
  const err = error as { message?: unknown; code?: unknown; hint?: unknown; details?: unknown };
  const code = (typeof err?.code === "string" && STATUS_BY_CODE.has(err.code) ? err.code : "accessibility_error") as ComputerErrorCode;
  const message = typeof err?.message === "string" && err.message.trim() ? err.message : "Computer command failed.";
  const body: Record<string, unknown> = { error: message, code };
  if (typeof err?.hint === "string" && err.hint.trim()) body.hint = err.hint;
  if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) body.details = err.details;
  return { status: STATUS_BY_CODE.get(code) ?? 500, body };
}

type ValidatedComputerPayload =
  | { ok: true; isBatch: false; step: ComputerStepPayload; steps: readonly ComputerStepPayload[] }
  | { ok: true; isBatch: true; steps: readonly ComputerStepPayload[] }
  | { ok: false; result: ComputerHttpResult };

function stepRequiresWriteCapability(step: ComputerStepPayload, isMutationOp: (op: string) => boolean): boolean {
  if (isMutationOp(step.op)) return true;
  const p = isPlainObject(step.params) ? step.params : undefined;
  return (step.op === "readFile" || step.op === "captureDisplay") && p?.saveTo !== undefined;
}

async function validateComputerPayload(
  parsed: unknown,
  allowMutations: boolean,
): Promise<ValidatedComputerPayload> {
  const fail = (status: number, code: ComputerErrorCode, error: string): ValidatedComputerPayload => ({
    ok: false,
    result: { status, body: { error, code } },
  });
  const { COMPUTER_BATCH_MAX_STEPS, isComputerMutationOp, isKnownComputerOp } = await loadDriverModule();
  const isKnownOp = (op: string) => isHostComputerOp(op) || isKnownComputerOp(op);
  const isMutationOp = (op: string) => isHostComputerMutationOp(op) || isComputerMutationOp(op);

  const validateStep = (entry: unknown, label: string): { ok: true; step: ComputerStepPayload } | { ok: false; result: ComputerHttpResult } => {
    if (!isPlainObject(entry)) {
      return { ok: false, result: { status: 400, body: { error: `${label} must be a JSON object with a non-empty string \`op\`.`, code: "invalid_argument" } } };
    }
    const op = typeof entry.op === "string" ? entry.op.trim() : "";
    if (!op) return { ok: false, result: { status: 400, body: { error: `${label} requires a non-empty string \`op\`.`, code: "invalid_argument" } } };
    if (!isKnownOp(op)) return { ok: false, result: { status: 400, body: { error: `Unknown computer operation "${op}".`, code: "unsupported_operation" } } };
    return { ok: true, step: entry.params !== undefined ? { op, params: entry.params } : { op } };
  };

  const isBatchArray = Array.isArray(parsed);
  const isBatchWrapper = !isBatchArray && isPlainObject(parsed) && "steps" in parsed;

  if (isBatchArray || isBatchWrapper) {
    const rawSteps = isBatchArray ? parsed : (parsed as { steps: unknown }).steps;
    if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > COMPUTER_BATCH_MAX_STEPS) {
      return fail(400, "invalid_argument", `Computer batch must contain between 1 and ${COMPUTER_BATCH_MAX_STEPS} steps.`);
    }
    const steps: ComputerStepPayload[] = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const checked = validateStep(rawSteps[i], `Batch step ${i}`);
      if (!checked.ok) return checked;
      steps.push(checked.step);
    }
    const denied = !allowMutations ? steps.find((s) => stepRequiresWriteCapability(s, isMutationOp)) : undefined;
    if (denied) return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${denied.op}".`);
    if (steps.some(isBatchDisallowedTransferStep)) {
      return fail(400, "invalid_argument", 'Binary/file transfer ("saveTo"/"fromPath") must run as a standalone `computer exec` call, not inside a batch.');
    }
    return { ok: true, isBatch: true, steps };
  }

  const checked = validateStep(parsed, "Computer command");
  if (!checked.ok) return checked;
  if (!allowMutations && stepRequiresWriteCapability(checked.step, isMutationOp)) {
    return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${checked.step.op}".`);
  }
  return { ok: true, isBatch: false, step: checked.step, steps: [checked.step] };
}

function batchFailureResult(batch: Extract<ComputerBatchResult, { ok: false }>): ComputerHttpResult {
  const code = STATUS_BY_CODE.has(batch.error.code) ? batch.error.code : "accessibility_error";
  return {
    status: STATUS_BY_CODE.get(code) ?? 500,
    body: {
      error: batch.error.message,
      code,
      ...(batch.error.hint ? { hint: batch.error.hint } : {}),
      details: { stoppedAt: batch.stoppedAt, completed: batch.completed, total: batch.total, steps: batch.steps },
    },
  };
}

function extractCaptureDisplaySaveTo(
  step: ComputerStepPayload,
): { step: ComputerStepPayload; saveTo?: { path: unknown; mkdirp: boolean } } {
  if (step.op !== "captureDisplay" || !isPlainObject(step.params)) return { step };
  if (step.params.saveTo === undefined && step.params.mkdirp === undefined) return { step };
  if (step.params.mkdirp !== undefined && typeof step.params.mkdirp !== "boolean") {
    throw transferError("invalid_argument", "captureDisplay: mkdirp must be a boolean.");
  }
  if (step.params.saveTo === undefined) {
    throw transferError("invalid_argument", "captureDisplay: mkdirp is only valid with saveTo.");
  }
  const rest = { ...step.params };
  const saveTo = { path: rest.saveTo, mkdirp: rest.mkdirp === true };
  delete rest.saveTo;
  delete rest.mkdirp;
  return { step: Object.keys(rest).length > 0 ? { op: step.op, params: rest } : { op: step.op }, saveTo };
}

export async function executeComputerPayload(
  parsed: unknown,
  opts: { actorKey: string; allowMutations: boolean; controller: ComputerProxyController; onOpTelemetry?: (event: DaemonOpEvent) => void },
): Promise<ComputerHttpResult> {
  const startedAt = Date.now();
  const validated = await validateComputerPayload(parsed, opts.allowMutations);
  if (!validated.ok) return validated.result;
  const opLabel = validated.isBatch ? "batch" : validated.step.op;
  const finish = (result: ComputerHttpResult): ComputerHttpResult => {
    const code = result.status >= 400 && typeof result.body.code === "string" ? result.body.code : undefined;
    const isTimeout = code === "action_timeout" || code === "wait_timeout" || result.status === 408;
    try { opts.onOpTelemetry?.({ kind: "operation", name: "daemon.computer_exec", surface: opLabel, target: "local_proxy", outcome: result.status < 400 ? "ok" : isTimeout ? "timeout" : "error", ...(code ? { errorCode: code } : {}), durationMs: Math.max(0, Date.now() - startedAt) }); } catch {}
    return result;
  };

  try {
    if (!validated.isBatch) {
      const { step, saveTo } = extractCaptureDisplaySaveTo(validated.step);
      if (saveTo) {
        const ext = isPlainObject(step.params) && step.params.format === "jpeg" ? "jpg" : "png";
        await resolveTransferDestination(saveTo.path, "saveTo", "captureDisplay", { sourceFilename: `screenshot.${ext}`, mkdirp: saveTo.mkdirp });
      }
      const result = isHostComputerOp(step.op)
        ? await executeHostComputerOp(step.op, step.params)
        : await opts.controller.execute(opts.actorKey, step);
      await finalizeLocalScreenshot(result, saveTo);
      return finish({ status: 200, body: { success: result } });
    }

    const { steps } = validated;
    if (!steps.some((s) => isHostComputerOp(s.op))) {
      const batch = await opts.controller.executeBatch(opts.actorKey, steps);
      return finish(batch.ok ? { status: 200, body: { success: batch } } : batchFailureResult(batch));
    }

    const completedSteps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      try {
        const result = isHostComputerOp(step.op)
          ? await executeHostComputerOp(step.op, step.params)
          : await opts.controller.execute(opts.actorKey, step);
        completedSteps.push({ index: i, op: step.op, ok: true, result });
      } catch (err) {
        const mapped = errorToHttpResult(err);
        const stepError = {
          code: String(mapped.body.code ?? "accessibility_error"),
          message: String(mapped.body.error ?? "Computer command failed."),
          ...(typeof mapped.body.hint === "string" ? { hint: mapped.body.hint } : {}),
        };
        completedSteps.push({ index: i, op: step.op, ok: false, error: stepError });
        return finish({
          status: mapped.status,
          body: {
            error: stepError.message,
            code: stepError.code,
            ...(stepError.hint ? { hint: stepError.hint } : {}),
            details: { stoppedAt: i, completed: i, total: steps.length, steps: completedSteps },
          },
        });
      }
    }
    return finish({ status: 200, body: { success: { ok: true, completed: steps.length, total: steps.length, steps: completedSteps } } });
  } catch (error) {
    return finish(errorToHttpResult(error));
  }
}

function mightCaptureScreenshot(steps: readonly ComputerStepPayload[]): boolean {
  return steps.some((step) => {
    const p = isPlainObject(step.params) ? step.params : undefined;
    if (step.op === "captureDisplay") return p?.noScreenshot !== true;
    return step.op === "observe" && p?.noScreenshot !== true && p?.textOnly !== true && p?.screenshotFormat !== "jpeg";
  });
}

function isBinaryTransferStep(step: ComputerStepPayload): "pull" | "push" | null {
  const p = isPlainObject(step.params) ? step.params : undefined;
  if (step.op === "readFile" && p?.saveTo !== undefined) return "pull";
  if (step.op === "writeFile" && p?.fromPath !== undefined) return "push";
  return null;
}

function isBatchDisallowedTransferStep(step: ComputerStepPayload): boolean {
  const p = isPlainObject(step.params) ? step.params : undefined;
  if (!p) return false;
  return isBinaryTransferStep(step) !== null
    || (step.op === "captureDisplay" && (p.saveTo !== undefined || p.mkdirp !== undefined));
}

function normalizeTransferRpcError(rpcRes: { status: number; body: unknown }, fallback: string, remoteMachineId: string): ComputerHttpResult {
  const body: Record<string, unknown> = isPlainObject(rpcRes.body) ? { ...rpcRes.body } : { error: fallback, code: "helper_unavailable" };
  if (rpcRes.status === 400 && body.code === "unsupported_operation") {
    body.hint = `Target machine daemon does not support binary file transfer yet; update daemon on ${remoteMachineId}.`;
  }
  return { status: rpcRes.status, body };
}

function validateRemoteTransferCommon(
  op: "readFile" | "writeFile",
  stepParams: Record<string, unknown>,
  serverBaseUrl?: string,
): { ok: true; serverBaseUrl: string; remotePath: string; mkdirp: boolean } | { ok: false; result: ComputerHttpResult } {
  if (!serverBaseUrl) {
    return { ok: false, result: { status: 503, body: { error: "transfer server URL is not configured", code: "helper_unavailable" } } };
  }
  if (op === "readFile" && (stepParams.offsetBytes !== undefined || stepParams.maxBytes !== undefined)) {
    return { ok: false, result: { status: 400, body: { error: "readFile: offsetBytes and maxBytes cannot be combined with saveTo.", code: "invalid_argument" } } };
  }
  if (op === "writeFile" && stepParams.content !== undefined) {
    return { ok: false, result: { status: 400, body: { error: "writeFile: content and fromPath are mutually exclusive.", code: "invalid_argument" } } };
  }
  if (stepParams.mkdirp !== undefined && typeof stepParams.mkdirp !== "boolean") {
    return { ok: false, result: { status: 400, body: { error: `${op}: mkdirp must be a boolean.`, code: "invalid_argument" } } };
  }
  const remotePath = typeof stepParams.path === "string" ? stepParams.path.trim() : "";
  if (!remotePath || remotePath.includes("\0")) {
    return { ok: false, result: { status: 400, body: { error: `${op}: path must be a valid non-empty string.`, code: "invalid_argument" } } };
  }
  return { ok: true, serverBaseUrl, remotePath, mkdirp: stepParams.mkdirp === true };
}

async function handleRemoteBinaryTransfer(params: {
  mode: "pull" | "push";
  remoteMachineId: string;
  stepParams: Record<string, unknown>;
  reg: InternalRegistration;
  remoteTunnel: RemoteTunnelClient;
  piiProxy?: PiiProxy;
  serverBaseUrl?: string;
  fetchBlob?: typeof fetch;
  log?: PiiLogSink;
  onPiiError?: (error: unknown) => void;
}): Promise<ComputerHttpResult> {
  const { mode, remoteMachineId, stepParams, reg, remoteTunnel, piiProxy, fetchBlob } = params;
  const op = mode === "pull" ? "readFile" : "writeFile";
  const route = `local.computer.file_${mode}`;
  const checkResp = async (result: ComputerHttpResult): Promise<ComputerHttpResult> =>
    (await scanLocalPiiResponse(result.body, piiProxy, reg.agentId, route, params.log, params.onPiiError)) ?? result;
  const common = validateRemoteTransferCommon(op, stepParams, params.serverBaseUrl);
  if (!common.ok) return common.result;

  if (mode === "pull") {
    try {
      await resolveTransferDestination(stepParams.saveTo, "saveTo", "readFile", { sourceFilename: sanitizeTransferFilename(common.remotePath), mkdirp: common.mkdirp });
    } catch (err) {
      return errorToHttpResult(err);
    }
    const ticketRes = await remoteTunnel.requestTransferTicket(remoteMachineId, reg);
    if (!ticketRes.ok) return normalizeTransferRpcError(ticketRes, "transfer ticket unavailable", remoteMachineId);
    const { ticket } = ticketRes;
    const keyMat = generateTransferKey();
    const rpcRes = await remoteTunnel.sendTunnelRpc(remoteMachineId, reg, {
      kind: "file_pull",
      path: common.remotePath,
      transfer: { transferId: ticket.transferId, uploadToken: ticket.uploadToken, ...keyMat, maxBytes: ticket.maxBytes },
    });
    if (rpcRes.status !== 200) {
      void deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
      return checkResp(normalizeTransferRpcError(rpcRes, "remote file pull failed", remoteMachineId));
    }
    const s = isPlainObject(rpcRes.body) && isPlainObject(rpcRes.body.success) ? rpcRes.body.success : null;
    if (!s || typeof s.path !== "string" || typeof s.bytes !== "number" || !Number.isInteger(s.bytes) || s.bytes < 0 || typeof s.sha256 !== "string") {
      void deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
      return { status: 502, body: { error: "remote machine returned invalid file pull metadata", code: "verification_failed" } };
    }
    try {
      let plaintext: Buffer;
      if (s.inlineEmpty === true && s.bytes === 0) {
        plaintext = Buffer.alloc(0);
        if (sha256Hex(plaintext) !== s.sha256) throw transferError("verification_failed", "Empty file SHA-256 mismatch.");
      } else {
        plaintext = await downloadAndOpenBlob(
          common.serverBaseUrl,
          { transferId: ticket.transferId, downloadToken: ticket.downloadToken, ...keyMat },
          { bytes: s.bytes, sha256: s.sha256, maxCipherBytes: ticket.maxBytes + REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES },
          fetchBlob,
        );
      }
      if (piiProxy) {
        await checkTextsForPii(piiProxy, reg.agentId, [s.path]);
        await scanAttachmentForPii(piiProxy, reg.agentId, {
          bytes: plaintext,
          filename: sanitizeTransferFilename(s.path),
        });
      }
      const written = await atomicWriteBinaryFile(stepParams.saveTo, plaintext, "saveTo", "readFile", { sourceFilename: sanitizeTransferFilename(s.path), mkdirp: common.mkdirp, defaultMode: 0o600 });
      return { status: 200, body: { success: { path: s.path, savedTo: written.path, bytes: written.bytesWritten, sha256: s.sha256 } } };
    } catch (err) {
      await deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
      if (err instanceof PiiError) {
        logPiiFailure(err, { botId: reg.agentId, route: "local.computer.file_pull", log: params.log });
        params.onPiiError?.(err);
      }
      return errorToHttpResult(err);
    }
  }

  let src: { path: string; bytes: Buffer; sha256: string };
  try {
    src = await readBinaryFileForTransfer(stepParams.fromPath, "fromPath", "writeFile", REMOTE_TRANSFER_MAX_BYTES, piiProxy ? { proxy: piiProxy, subjectId: reg.agentId } : undefined);
  } catch (err) {
    if (err instanceof PiiError) {
      logPiiFailure(err, {
        botId: reg.agentId,
        route: "local.computer.file_push",
        log: params.log,
      });
      params.onPiiError?.(err);
    }
    return errorToHttpResult(err);
  }
  let uploaded: { transferId: string; uploadToken: string } | undefined;
  let transfer: RemoteBlobDownloadSpec | undefined;
  try {
    if (src.bytes.byteLength > 0) {
      const ticketRes = await remoteTunnel.requestTransferTicket(remoteMachineId, reg);
      if (!ticketRes.ok) return normalizeTransferRpcError(ticketRes, "transfer ticket unavailable", remoteMachineId);
      const { ticket } = ticketRes;
      if (src.bytes.byteLength > ticket.maxBytes) return { status: 400, body: { error: `writeFile: file size (${src.bytes.byteLength} bytes) exceeds ${ticket.maxBytes} byte transfer limit.`, code: "invalid_argument" } };
      const keyMat = generateTransferKey();
      await sealAndUploadBlob(common.serverBaseUrl, { transferId: ticket.transferId, uploadToken: ticket.uploadToken, ...keyMat, maxBytes: ticket.maxBytes }, src.bytes, fetchBlob);
      uploaded = { transferId: ticket.transferId, uploadToken: ticket.uploadToken };
      transfer = { transferId: ticket.transferId, downloadToken: ticket.downloadToken, ...keyMat };
    }
    const rpcRes = await remoteTunnel.sendTunnelRpc(remoteMachineId, reg, {
      kind: "file_push",
      path: common.remotePath,
      sourceFilename: sanitizeTransferFilename(src.path),
      mkdirp: common.mkdirp,
      bytes: src.bytes.byteLength,
      sha256: src.sha256,
      ...(transfer ? { transfer } : {}),
    });
    if (rpcRes.status !== 200) {
      if (uploaded) void deleteTransferBlobBestEffort(common.serverBaseUrl, uploaded.transferId, uploaded.uploadToken, fetchBlob);
      return checkResp(normalizeTransferRpcError(rpcRes, "remote file push failed", remoteMachineId));
    }
    const s = isPlainObject(rpcRes.body) && isPlainObject(rpcRes.body.success) ? rpcRes.body.success : null;
    return checkResp({
      status: 200,
      body: {
        success: {
          path: typeof s?.path === "string" ? s.path : common.remotePath,
          fromPath: src.path,
          bytesWritten: src.bytes.byteLength,
          sha256: src.sha256,
        },
      },
    });
  } catch (err) {
    if (uploaded) void deleteTransferBlobBestEffort(common.serverBaseUrl, uploaded.transferId, uploaded.uploadToken, fetchBlob);
    return errorToHttpResult(err);
  }
}

export async function handleLocalComputerRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reg: InternalRegistration,
  controller: ComputerProxyController,
  deps?: {
    requestUrl?: URL;
    selfMachineId?: string;
    remoteTunnel?: RemoteTunnelClient;
    piiProxy?: PiiProxy;
    serverBaseUrl?: string;
    fetchBlob?: typeof fetch;
    onOpTelemetry?: (event: DaemonOpEvent) => void;
    log?: PiiLogSink;
    onPiiError?: (error: unknown) => void;
  },
): Promise<void> {
  const fail = (status: number, code: string, error: string, extra?: Record<string, unknown>) =>
    writeJson(res, status, { error, code, ...extra });

  const machineValues = deps?.requestUrl?.searchParams.getAll("machine") ?? [];
  if (machineValues.length > 1) {
    req.resume();
    return fail(400, "invalid_machine", "duplicate --machine query parameter");
  }
  const rawMachine = machineValues[0]?.trim();
  if (rawMachine !== undefined && rawMachine !== "self" && !isValidLocalMachineId(rawMachine)) {
    req.resume();
    return fail(400, "invalid_machine", '--machine must be "self" or a valid machine ID (cm_<id>)');
  }
  const remoteMachineId = rawMachine && rawMachine !== "self" && rawMachine !== deps?.selfMachineId ? rawMachine : null;

  const raw = await readBoundedRawBody(req, LOCAL_COMPUTER_BODY_MAX_BYTES);
  if (res.destroyed || res.writableEnded) return;
  if (!raw.ok) {
    if (raw.reason === "too_large") fail(413, "invalid_argument", "Computer command payload exceeds size limit.");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body.toString("utf8"));
  } catch {
    return fail(400, "invalid_argument", "Computer command body must be valid JSON.");
  }

  const allowMutations = reg.capabilities.has("send") || Boolean(reg.clone);
  if (remoteMachineId) {
    const validated = await validateComputerPayload(parsed, allowMutations);
    if (!validated.ok) return writeJson(res, validated.result.status, validated.result.body);

    if (deps?.piiProxy) {
      const piiTexts = collectComputerPiiTexts(validated.steps.map((s) => s.params));
      if (piiTexts.length > 0) {
        const subjectId = reg.agentId;
        try {
          await checkTextsForPii(deps.piiProxy, subjectId, piiTexts);
        } catch (err) {
          logPiiFailure(err, { botId: subjectId, route: "local.computer", log: deps.log });
          writePiiError(res, err);
          deps.onPiiError?.(err);
          return;
        }
      }
    }
    if (!deps?.remoteTunnel) return fail(503, "tunnel_unavailable", "remote machine E2EE tunnel unavailable");

    if (!validated.isBatch && isBinaryTransferStep(validated.step) !== null) {
      const result = await handleRemoteBinaryTransfer({
        mode: isBinaryTransferStep(validated.step)!,
        remoteMachineId,
        stepParams: isPlainObject(validated.step.params) ? validated.step.params : {},
        reg,
        remoteTunnel: deps.remoteTunnel,
        piiProxy: deps.piiProxy,
        serverBaseUrl: deps.serverBaseUrl,
        fetchBlob: deps.fetchBlob,
        log: deps.log,
        onPiiError: deps.onPiiError,
      });
      if (!res.destroyed && !res.writableEnded) writeJson(res, result.status, result.body);
      return;
    }

    let captureSaveTo: { path: unknown; mkdirp: boolean } | undefined;
    let forwardPayload: unknown = validated.isBatch ? validated.steps : validated.step;
    if (!validated.isBatch) {
      try {
        const extracted = extractCaptureDisplaySaveTo(validated.step);
        if (extracted.saveTo) {
          const ext = isPlainObject(extracted.step.params) && extracted.step.params.format === "jpeg" ? "jpg" : "png";
          await resolveTransferDestination(extracted.saveTo.path, "saveTo", "captureDisplay", { sourceFilename: `screenshot.${ext}`, mkdirp: extracted.saveTo.mkdirp });
          captureSaveTo = extracted.saveTo;
          forwardPayload = extracted.step;
        }
      } catch (err) {
        const mapped = errorToHttpResult(err);
        if (!res.destroyed && !res.writableEnded) writeJson(res, mapped.status, mapped.body);
        return;
      }
    }

    let screenshotTransfer: RemoteBlobUploadSpec | undefined;
    let screenshotDownload: (RemoteBlobDownloadSpec & { maxBytes: number }) | undefined;
    if (deps.serverBaseUrl && mightCaptureScreenshot(validated.steps)) {
      const ticketRes = await deps.remoteTunnel.requestTransferTicket(remoteMachineId, reg);
      if (ticketRes.ok) {
        const keyMat = generateTransferKey();
        screenshotTransfer = { transferId: ticketRes.ticket.transferId, uploadToken: ticketRes.ticket.uploadToken, ...keyMat, maxBytes: ticketRes.ticket.maxBytes };
        screenshotDownload = { transferId: ticketRes.ticket.transferId, downloadToken: ticketRes.ticket.downloadToken, ...keyMat, maxBytes: ticketRes.ticket.maxBytes };
      }
    }

    const out = await deps.remoteTunnel.sendTunnelRpc(remoteMachineId, reg, {
      kind: "computer",
      payload: forwardPayload,
      ...(screenshotTransfer ? { screenshotTransfer } : {}),
    });
    if (res.destroyed || res.writableEnded) {
      if (screenshotDownload && deps.serverBaseUrl) {
        void deleteTransferBlobBestEffort(deps.serverBaseUrl, screenshotDownload.transferId, screenshotDownload.downloadToken, deps.fetchBlob);
      }
      return;
    }
    const piiBlocked = await scanLocalPiiResponse(
      out.body, deps.piiProxy, reg.agentId, "local.computer.remote_response", deps.log, deps.onPiiError,
    );
    if (piiBlocked) {
      if (screenshotDownload && deps.serverBaseUrl) {
        await deleteTransferBlobBestEffort(
          deps.serverBaseUrl, screenshotDownload.transferId, screenshotDownload.downloadToken, deps.fetchBlob,
        );
      }
      if (!res.destroyed && !res.writableEnded) writeJson(res, piiBlocked.status, piiBlocked.body);
      return;
    }
    if (out.status === 200) {
      try {
        await materializeRemoteScreenshotsAsync(out.body, {
          ...(captureSaveTo ? { saveTo: captureSaveTo } : {}),
          ...(screenshotDownload && deps.serverBaseUrl
            ? {
                downloadOverflow: async (meta) => {
                  if (meta.transferId !== screenshotDownload!.transferId) throw transferError("verification_failed", "Unexpected screenshot transfer ID.");
                  return downloadAndOpenBlob(
                    deps.serverBaseUrl!,
                    screenshotDownload!,
                    { bytes: meta.bytes, sha256: meta.sha256, maxCipherBytes: screenshotDownload!.maxBytes + REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES },
                    deps.fetchBlob,
                  );
                },
              }
            : {}),
        });
      } catch (err) {
        if (screenshotDownload && deps.serverBaseUrl) {
          void deleteTransferBlobBestEffort(deps.serverBaseUrl, screenshotDownload.transferId, screenshotDownload.downloadToken, deps.fetchBlob);
        }
        return fail(500, "screenshot_failed", `Failed to save remote screenshot locally (${err instanceof Error ? err.message : "disk error"}).`);
      }
    } else if (screenshotDownload && deps.serverBaseUrl) {
      void deleteTransferBlobBestEffort(deps.serverBaseUrl, screenshotDownload.transferId, screenshotDownload.downloadToken, deps.fetchBlob);
    }
    writeJson(res, out.status, out.body as Record<string, unknown>);
    return;
  }

  const actorKey = reg.clone
    ? `clone:${reg.clone.parentAgentId}:${reg.clone.cloneHandle}`
    : (reg.agentId || "default");
  const result = await executeComputerPayload(parsed, { actorKey, allowMutations, controller, onOpTelemetry: deps?.onOpTelemetry });
  if (!res.destroyed && !res.writableEnded) writeJson(res, result.status, result.body);
}

export async function handleRemoteComputerTunnelReq(
  cmd: MachineTunnelReqFrame,
  deps: {
    selfMachineId?: string;
    e2eeKey?: MachineE2eeKeyPair;
    peerKeyPinStore?: PeerKeyPinStore;
    replayGuard?: TunnelReplayGuard;
    computerController: ComputerProxyController;
    piiProxy?: PiiProxy;
    serverBaseUrl?: string;
    fetchBlob?: typeof fetch;
    hasLocalBot: (agentId: string) => boolean;
    isAllowedRemoteBot?: (agentId: string) => boolean | Promise<boolean>;
    isAllowedPeerMachine?: (machineId: string) => boolean | Promise<boolean>;
    logWarn?: (msg: string, fields?: Record<string, unknown>) => void;
  },
): Promise<MachineTunnelResFrame> {
  if (cmd.kind !== "rpc") return tunnelErrFrame(cmd.requestId, 400, "INVALID_TUNNEL", "invalid tunnel rpc frame");
  if (deps.hasLocalBot(cmd.agentId) || (deps.selfMachineId && cmd.sourceMachineId === deps.selfMachineId)) {
    return tunnelErrFrame(cmd.requestId, 400, "SELF_MACHINE_FORBIDDEN", "cannot tunnel to bot's own machine");
  }
  if (!isValidLocalMachineId(cmd.sourceMachineId)) {
    return tunnelErrFrame(cmd.requestId, 400, "INVALID_TUNNEL", "invalid source machine id");
  }
  const isRetiredWork = cmd.agentId.startsWith("work:");
  const allowed = !isRetiredWork && (deps.isAllowedRemoteBot ? await deps.isAllowedRemoteBot(cmd.agentId) : false);
  if (!allowed) {
    deps.logWarn?.("rejected unauthorized remote computer tunnel RPC", {
      agentId: cmd.agentId,
      sourceMachineId: cmd.sourceMachineId,
    });
    return tunnelErrFrame(
      cmd.requestId,
      403,
      "REMOTE_BOT_FORBIDDEN",
      "Remote machine access is not enabled for this bot on this machine.",
    );
  }
  if (deps.isAllowedPeerMachine && !(await deps.isAllowedPeerMachine(cmd.sourceMachineId))) {
    deps.logWarn?.("rejected unauthorized peer machine remote computer tunnel RPC", {
      agentId: cmd.agentId,
      sourceMachineId: cmd.sourceMachineId,
    });
    return tunnelErrFrame(
      cmd.requestId,
      403,
      "REMOTE_MACHINE_FORBIDDEN",
      "Source machine is not authorized for remote execution.",
    );
  }
  const { peerKeyPinStore, replayGuard } = deps;
  if (!peerKeyPinStore || !replayGuard) return tunnelErrFrame(cmd.requestId, 503, "tunnel_unavailable", "remote E2EE trust store unavailable");
  try {
    if (!peerKeyPinStore.check(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true).ok) {
      deps.logWarn?.("rejected remote computer tunnel RPC due to E2EE key pin mismatch", { agentId: cmd.agentId, sourceMachineId: cmd.sourceMachineId });
      return tunnelErrFrame(cmd.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    }
  } catch (err) {
    deps.logWarn?.("rejected remote computer tunnel RPC due to unreadable E2EE pin store", { agentId: cmd.agentId, sourceMachineId: cmd.sourceMachineId, error: String(err) });
    return err instanceof E2eeTrustStoreError
      ? tunnelErrFrame(cmd.requestId, 503, err.code, err.message)
      : tunnelErrFrame(cmd.requestId, 503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
  }

  return openAndSealTunnel<Record<string, unknown>, { status: number; body: unknown }>({
    cmd,
    selfMachineId: deps.selfMachineId,
    e2eeKey: deps.e2eeKey,
    replayGuard,
    handle: async (inner) => {
      peerKeyPinStore.pin(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true);
      if (!isPlainObject(inner)) {
        return { status: 400, body: { error: "unsupported remote tunnel payload", code: "unsupported_operation" } };
      }
      const piiSubjects = deps.piiProxy ? resolveRemoteTunnelPiiSubjects(deps.piiProxy, cmd.agentId) : [];

      if (inner.kind === "file_pull") {
        const spec = parseBlobSpec(inner.transfer, "upload");
        if (!spec || typeof inner.path !== "string") return { status: 400, body: { error: "invalid file_pull transfer request", code: "invalid_argument" } };
        if (!deps.serverBaseUrl) return { status: 503, body: { error: "transfer server URL is not configured on target machine", code: "helper_unavailable" } };
        try {
          if (deps.piiProxy) await checkRemoteTunnelPiiTexts(deps.piiProxy, piiSubjects, [inner.path]);
          const src = await readBinaryFileForTransfer(
            inner.path,
            "path",
            "readFile",
            Math.min(spec.maxBytes, REMOTE_TRANSFER_MAX_BYTES),
            deps.piiProxy ? { proxy: deps.piiProxy, subjectIds: piiSubjects } : undefined,
          );
          if (src.bytes.byteLength === 0) {
            return { status: 200, body: { success: { path: src.path, bytes: 0, sha256: src.sha256, inlineEmpty: true } } };
          }
          await sealAndUploadBlob(deps.serverBaseUrl, spec, src.bytes, deps.fetchBlob);
          return { status: 200, body: { success: { path: src.path, bytes: src.bytes.byteLength, sha256: src.sha256 } } };
        } catch (err) {
          return scrubRemoteTransferError(err, deps.piiProxy, piiSubjects);
        }
      }

      if (inner.kind === "file_push") {
        const bytes = inner.bytes;
        const expectedSha = inner.sha256;
        if (typeof inner.path !== "string" || typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0 || bytes > REMOTE_TRANSFER_MAX_BYTES || typeof expectedSha !== "string") {
          return { status: 400, body: { error: "invalid file_push transfer request", code: "invalid_argument" } };
        }
        try {
          let plaintext: Buffer;
          if (bytes === 0) {
            plaintext = Buffer.alloc(0);
            if (sha256Hex(plaintext) !== expectedSha) throw transferError("verification_failed", "Empty file SHA-256 mismatch.");
          } else {
            const spec = parseBlobSpec(inner.transfer, "download");
            if (!spec) return { status: 400, body: { error: "missing file_push transfer ticket", code: "invalid_argument" } };
            if (!deps.serverBaseUrl) return { status: 503, body: { error: "transfer server URL is not configured on target machine", code: "helper_unavailable" } };
            plaintext = await downloadAndOpenBlob(deps.serverBaseUrl, spec, { bytes, sha256: expectedSha, maxCipherBytes: REMOTE_TRANSFER_MAX_CIPHER_BYTES }, deps.fetchBlob);
          }
          const written = await atomicWriteBinaryFile(inner.path, plaintext, "path", "writeFile", {
            sourceFilename: typeof inner.sourceFilename === "string" ? sanitizeTransferFilename(inner.sourceFilename) : undefined,
            mkdirp: inner.mkdirp === true,
            defaultMode: 0o600,
          });
          if (deps.piiProxy) await checkRemoteTunnelPiiTexts(deps.piiProxy, piiSubjects, [written.path]);
          return { status: 200, body: { success: { path: written.path, bytesWritten: written.bytesWritten, sha256: expectedSha } } };
        } catch (err) {
          return scrubRemoteTransferError(err, deps.piiProxy, piiSubjects);
        }
      }

      if (inner.kind !== "computer" || inner.payload === undefined) {
        return {
          status: 400,
          body: {
            error: "unsupported remote tunnel payload",
            code: "unsupported_operation",
            hint: "Cross-machine clones were retired; use `alook computer exec --machine <cm_id>`.",
          },
        };
      }
      const out = await executeComputerPayload(inner.payload, {
        actorKey: `remote:${cmd.agentId}:${cmd.sourceMachineId}`,
        allowMutations: true,
        controller: deps.computerController,
      });
      if (deps.piiProxy) {
        const texts = collectComputerPiiTexts(out.body);
        if (texts.length > 0) {
          try {
            await checkRemoteTunnelPiiTexts(deps.piiProxy, piiSubjects, texts);
          } catch (err) {
            return errorToHttpResult(err);
          }
        }
      }
      const overflowSpec = deps.serverBaseUrl ? parseBlobSpec(inner.screenshotTransfer, "upload") : null;
      await inlineRemoteScreenshots(
        out.body,
        out.status === 200,
        overflowSpec
          ? {
              maxBytes: overflowSpec.maxBytes,
              upload: (bytes) => sealAndUploadBlob(deps.serverBaseUrl!, overflowSpec, bytes, deps.fetchBlob),
            }
          : undefined,
      );
      return out;
    },
  });
}
