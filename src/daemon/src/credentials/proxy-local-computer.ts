import type * as http from "node:http";
import type { URL } from "node:url";
import type { ComputerDriver, ComputerErrorCode } from "@alook/computer-driver";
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
import { isValidBotPiiId, MACHINE_INHERITED_PII_ID } from "../pii/store.js";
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
  inlineRemoteScreenshots,
  materializeRemoteScreenshotsAsync,
} from "./computer-host-ops.js";
import {
  executeComputerScript,
  getVerifiedScreenshotHashes,
  validateComputerScriptInput,
} from "./computer-script-runner.js";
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
  skipInlinedScreenshotData = false,
  isFenced?: () => boolean,
): Promise<ComputerHttpResult | null> {
  if (!piiProxy) return null;
  const texts = collectComputerPiiTexts(body, { skipInlinedScreenshotData });
  if (texts.length === 0) return null;
  try {
    await checkTextsForPii(piiProxy, agentId, texts);
    return null;
  } catch (err) {
    if (isFenced?.()) return null;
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

export type ComputerDriverFactory = () => ComputerDriver | Promise<ComputerDriver>;
interface ComputerStepPayload { op: string; params?: unknown }

export interface ComputerProxyController {
  execute(actorKey: string, command: ComputerStepPayload, options?: { signal?: AbortSignal }): Promise<unknown>;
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
    execute: async (actorKey, command, options) => (await getDriver(actorKey)).execute(command, options),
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
  | { ok: true; kind: "run"; code: string; timeoutMs?: number }
  | { ok: true; kind: "pull"; params: Record<string, unknown> }
  | { ok: true; kind: "push"; params: Record<string, unknown> }
  | { ok: false; result: ComputerHttpResult };

function validateComputerPayload(
  parsed: unknown,
  allowMutations: boolean,
  isRemote: boolean,
): ValidatedComputerPayload {
  const fail = (status: number, code: ComputerErrorCode, error: string, hint?: string): ValidatedComputerPayload => ({
    ok: false,
    result: { status, body: { error, code, ...(hint ? { hint } : {}) } },
  });
  if (!isPlainObject(parsed)) {
    return fail(400, "invalid_argument", 'Computer payload must be a JSON object with `op: "run" | "pull" | "push"`.');
  }
  const op = typeof parsed.op === "string" ? parsed.op.trim() : "";
  const params = isPlainObject(parsed.params) ? parsed.params : {};

  if (op === "run") {
    try {
      const checked = validateComputerScriptInput(params.code, params.timeoutMs, isRemote);
      return { ok: true, kind: "run", code: checked.code, ...(params.timeoutMs !== undefined ? { timeoutMs: checked.timeoutMs } : {}) };
    } catch (err) {
      return { ok: false, result: errorToHttpResult(err) };
    }
  }

  if (op === "pull" || op === "push") {
    if (!allowMutations) {
      return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${op}".`);
    }
    const localField = op === "pull" ? "saveTo" : "fromPath";
    if (typeof params[localField] !== "string" || !params[localField].trim()) {
      return fail(400, "invalid_argument", `computer ${op}: "${localField}" must be a non-empty local path string.`);
    }
    return { ok: true, kind: op, params };
  }

  return fail(
    400,
    "unsupported_operation",
    `Unsupported computer payload op "${op || "(missing)"}".`,
    'Use `alook computer run` (Code-Act JS) or `alook computer pull|push`. Run `alook computer schema` for the API.',
  );
}

export async function executeComputerPayload(
  parsed: unknown,
  opts: {
    actorKey: string;
    allowMutations: boolean;
    controller: ComputerProxyController;
    isRemote?: boolean;
    signal?: AbortSignal;
    onOpTelemetry?: (event: DaemonOpEvent) => void;
  },
): Promise<ComputerHttpResult> {
  const startedAt = Date.now();
  const validated = validateComputerPayload(parsed, opts.allowMutations, opts.isRemote === true);
  if (!validated.ok) return validated.result;
  const opLabel = validated.kind;
  const finish = (result: ComputerHttpResult): ComputerHttpResult => {
    const code = result.status >= 400 && typeof result.body.code === "string" ? result.body.code : undefined;
    const isTimeout = code === "action_timeout" || code === "wait_timeout" || result.status === 408;
    try {
      opts.onOpTelemetry?.({
        kind: "operation",
        name: "daemon.computer_exec",
        surface: opLabel,
        target: "local_proxy",
        outcome: result.status < 400 ? "ok" : isTimeout ? "timeout" : "error",
        ...(code ? { errorCode: code } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch {}
    return result;
  };

  try {
    if (validated.kind === "run") {
      const result = await executeComputerScript({
        code: validated.code,
        timeoutMs: validated.timeoutMs,
        isRemote: opts.isRemote === true,
        actorKey: opts.actorKey,
        allowMutations: opts.allowMutations,
        controller: opts.controller,
        signal: opts.signal,
      });
      return finish({ status: 200, body: { success: result } });
    }
    const hostOp = validated.kind === "pull" ? "readFile" : "writeFile";
    const result = await executeHostComputerOp(hostOp, validated.params);
    return finish({ status: 200, body: { success: result } });
  } catch (error) {
    return finish(errorToHttpResult(error));
  }
}

const SCRIPT_SCREENSHOT_HINT_RE = /\b(?:observe|captureDisplay|screenshot|noScreenshot)\b/;

function mightCaptureScreenshotInCode(code: string): boolean {
  return SCRIPT_SCREENSHOT_HINT_RE.test(code);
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
  assertWriteAlive?: () => boolean;
}): Promise<ComputerHttpResult | null> {
  const { mode, remoteMachineId, stepParams, reg, remoteTunnel, piiProxy, fetchBlob, assertWriteAlive } = params;
  const isFenced = (): boolean => Boolean(assertWriteAlive && !assertWriteAlive());
  const op = mode === "pull" ? "readFile" : "writeFile";
  const route = `local.computer.file_${mode}`;
  const checkResp = async (result: ComputerHttpResult): Promise<ComputerHttpResult> =>
    (await scanLocalPiiResponse(
      result.body, piiProxy, reg.agentId, route, params.log, params.onPiiError, false, isFenced,
    )) ?? result;
  const common = validateRemoteTransferCommon(op, stepParams, params.serverBaseUrl);
  if (!common.ok) return common.result;

  if (mode === "pull") {
    try {
      await resolveTransferDestination(stepParams.saveTo, "saveTo", "readFile", { sourceFilename: sanitizeTransferFilename(common.remotePath), mkdirp: common.mkdirp });
    } catch (err) {
      return errorToHttpResult(err);
    }
    if (isFenced()) return null;
    const ticketRes = await remoteTunnel.requestTransferTicket(remoteMachineId, reg);
    if (isFenced()) return null;
    if (!ticketRes.ok) return normalizeTransferRpcError(ticketRes, "transfer ticket unavailable", remoteMachineId);
    const { ticket } = ticketRes;
    const keyMat = generateTransferKey();
    const rpcRes = await remoteTunnel.sendTunnelRpc(remoteMachineId, reg, {
      kind: "file_pull",
      path: common.remotePath,
      transfer: { transferId: ticket.transferId, uploadToken: ticket.uploadToken, ...keyMat, maxBytes: ticket.maxBytes },
    });
    if (isFenced()) {
      await deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
      return null;
    }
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
      if (isFenced()) {
        await deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
        return null;
      }
      if (piiProxy) {
        await checkTextsForPii(piiProxy, reg.agentId, [s.path]);
        await scanAttachmentForPii(piiProxy, reg.agentId, {
          bytes: plaintext,
          filename: sanitizeTransferFilename(s.path),
        });
        if (isFenced()) {
          await deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
          return null;
        }
      }
      const written = await atomicWriteBinaryFile(stepParams.saveTo, plaintext, "saveTo", "readFile", { sourceFilename: sanitizeTransferFilename(s.path), mkdirp: common.mkdirp, defaultMode: 0o600 });
      if (isFenced()) return null;
      return { status: 200, body: { success: { path: s.path, savedTo: written.path, bytes: written.bytesWritten, sha256: s.sha256 } } };
    } catch (err) {
      await deleteTransferBlobBestEffort(common.serverBaseUrl, ticket.transferId, ticket.downloadToken, fetchBlob);
      if (isFenced()) return null;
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
    if (isFenced()) return null;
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
  if (isFenced()) return null;
  let uploaded: { transferId: string; uploadToken: string } | undefined;
  let transfer: RemoteBlobDownloadSpec | undefined;
  try {
    if (src.bytes.byteLength > 0) {
      const ticketRes = await remoteTunnel.requestTransferTicket(remoteMachineId, reg);
      if (isFenced()) return null;
      if (!ticketRes.ok) return normalizeTransferRpcError(ticketRes, "transfer ticket unavailable", remoteMachineId);
      const { ticket } = ticketRes;
      if (src.bytes.byteLength > ticket.maxBytes) return { status: 400, body: { error: `writeFile: file size (${src.bytes.byteLength} bytes) exceeds ${ticket.maxBytes} byte transfer limit.`, code: "invalid_argument" } };
      const keyMat = generateTransferKey();
      await sealAndUploadBlob(common.serverBaseUrl, { transferId: ticket.transferId, uploadToken: ticket.uploadToken, ...keyMat, maxBytes: ticket.maxBytes }, src.bytes, fetchBlob);
      uploaded = { transferId: ticket.transferId, uploadToken: ticket.uploadToken };
      transfer = { transferId: ticket.transferId, downloadToken: ticket.downloadToken, ...keyMat };
      if (isFenced()) {
        await deleteTransferBlobBestEffort(common.serverBaseUrl, uploaded.transferId, uploaded.uploadToken, fetchBlob);
        return null;
      }
    }
    const rpcRes = await remoteTunnel.sendTunnelRpc(remoteMachineId, reg, {
      kind: "file_push",
      allowMutations: true,
      path: common.remotePath,
      sourceFilename: sanitizeTransferFilename(src.path),
      mkdirp: common.mkdirp,
      bytes: src.bytes.byteLength,
      sha256: src.sha256,
      ...(transfer ? { transfer } : {}),
    });
    if (rpcRes.status !== 200) {
      if (uploaded) {
        await deleteTransferBlobBestEffort(common.serverBaseUrl, uploaded.transferId, uploaded.uploadToken, fetchBlob);
      }
      if (isFenced()) return null;
      const errResp = await checkResp(normalizeTransferRpcError(rpcRes, "remote file push failed", remoteMachineId));
      return isFenced() ? null : errResp;
    }
    if (isFenced()) return null;
    const s = isPlainObject(rpcRes.body) && isPlainObject(rpcRes.body.success) ? rpcRes.body.success : null;
    const okResp = await checkResp({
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
    return isFenced() ? null : okResp;
  } catch (err) {
    if (uploaded) {
      await deleteTransferBlobBestEffort(common.serverBaseUrl, uploaded.transferId, uploaded.uploadToken, fetchBlob);
    }
    if (isFenced()) return null;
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
    assertWriteAlive?: () => boolean;
  },
): Promise<void> {
  const fail = (status: number, code: string, error: string, extra?: Record<string, unknown>) => {
    if (!res.destroyed && !res.writableEnded) writeJson(res, status, { error, code, ...extra });
  };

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
  if (deps?.assertWriteAlive && !deps.assertWriteAlive()) return;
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

  const allowMutations = reg.capabilities.has("send");
  if (remoteMachineId) {
    const validated = validateComputerPayload(parsed, allowMutations, true);
    if (!validated.ok) return writeJson(res, validated.result.status, validated.result.body);

    if (deps?.piiProxy) {
      const piiTexts = validated.kind === "run"
        ? [validated.code]
        : collectComputerPiiTexts(validated.params);
      if (piiTexts.length > 0) {
        const subjectId = reg.agentId;
        try {
          await checkTextsForPii(deps.piiProxy, subjectId, piiTexts);
        } catch (err) {
          if (deps.assertWriteAlive && !deps.assertWriteAlive()) return;
          logPiiFailure(err, { botId: subjectId, route: "local.computer", log: deps.log });
          writePiiError(res, err);
          deps.onPiiError?.(err);
          return;
        }
      }
      if (deps.assertWriteAlive && !deps.assertWriteAlive()) return;
    }
    if (!deps?.remoteTunnel) return fail(503, "tunnel_unavailable", "remote machine E2EE tunnel unavailable");

    if (validated.kind === "pull" || validated.kind === "push") {
      const result = await handleRemoteBinaryTransfer({
        mode: validated.kind,
        remoteMachineId,
        stepParams: validated.params,
        reg,
        remoteTunnel: deps.remoteTunnel,
        piiProxy: deps.piiProxy,
        serverBaseUrl: deps.serverBaseUrl,
        fetchBlob: deps.fetchBlob,
        log: deps.log,
        onPiiError: deps.onPiiError,
        assertWriteAlive: deps.assertWriteAlive,
      });
      if (result && !res.destroyed && !res.writableEnded) writeJson(res, result.status, result.body);
      return;
    }

    const forwardPayload = {
      op: "run",
      params: {
        code: validated.code,
        ...(validated.timeoutMs !== undefined ? { timeoutMs: validated.timeoutMs } : {}),
      },
    };

    let screenshotTransfer: RemoteBlobUploadSpec | undefined;
    let screenshotDownload: (RemoteBlobDownloadSpec & { maxBytes: number }) | undefined;
    const cleanupScreenshotBlob = async (): Promise<void> => {
      if (!screenshotDownload || !deps.serverBaseUrl) return;
      await deleteTransferBlobBestEffort(
        deps.serverBaseUrl,
        screenshotDownload.transferId,
        screenshotDownload.downloadToken,
        deps.fetchBlob,
      );
    };
    if (deps.serverBaseUrl && mightCaptureScreenshotInCode(validated.code)) {
      const ticketRes = await deps.remoteTunnel.requestTransferTicket(remoteMachineId, reg);
      if (deps.assertWriteAlive && !deps.assertWriteAlive()) return;
      if (ticketRes.ok) {
        const keyMat = generateTransferKey();
        screenshotTransfer = { transferId: ticketRes.ticket.transferId, uploadToken: ticketRes.ticket.uploadToken, ...keyMat, maxBytes: ticketRes.ticket.maxBytes };
        screenshotDownload = { transferId: ticketRes.ticket.transferId, downloadToken: ticketRes.ticket.downloadToken, ...keyMat, maxBytes: ticketRes.ticket.maxBytes };
      }
    }

    const remoteAbort = new AbortController();
    const onRemoteClose = () => {
      if (!res.writableEnded) remoteAbort.abort();
    };
    res.once("close", onRemoteClose);
    let out: { status: number; body: unknown };
    try {
      out = await deps.remoteTunnel.sendTunnelRpc(
        remoteMachineId,
        reg,
        {
          kind: "computer",
          payload: forwardPayload,
          allowMutations,
          ...(screenshotTransfer ? { screenshotTransfer } : {}),
        },
        remoteAbort.signal,
      );
    } finally {
      res.off("close", onRemoteClose);
    }
    if (res.destroyed || res.writableEnded || (deps.assertWriteAlive && !deps.assertWriteAlive())) {
      await cleanupScreenshotBlob();
      return;
    }
    const hasScriptTrace = isPlainObject(out.body) && isPlainObject(out.body.details) && Array.isArray(out.body.details.trace);
    if (out.status === 400 && isPlainObject(out.body) && out.body.code === "unsupported_operation" && !hasScriptTrace) {
      out.body = {
        ...out.body,
        hint: `Target machine daemon does not support Code-Act \`computer run\` yet; update daemon on ${remoteMachineId}.`,
      };
    }
    const piiBlocked = await scanLocalPiiResponse(
      out.body,
      deps.piiProxy,
      reg.agentId,
      "local.computer.remote_response",
      deps.log,
      deps.onPiiError,
      out.status === 200,
      () => Boolean(deps.assertWriteAlive && !deps.assertWriteAlive()),
    );
    if (deps.assertWriteAlive && !deps.assertWriteAlive()) {
      await cleanupScreenshotBlob();
      return;
    }
    if (piiBlocked) {
      await cleanupScreenshotBlob();
      if (!res.destroyed && !res.writableEnded) writeJson(res, piiBlocked.status, piiBlocked.body);
      return;
    }
    if (out.status === 200) {
      try {
        const materialized = await materializeRemoteScreenshotsAsync(out.body, {
          ...(deps.assertWriteAlive ? { assertWriteAlive: deps.assertWriteAlive } : {}),
          ...(deps.piiProxy
            ? {
                scanBytes: async (bytes, filename) => {
                  await scanAttachmentForPii(deps.piiProxy!, reg.agentId, { bytes, filename });
                },
              }
            : {}),
          ...(screenshotDownload && deps.serverBaseUrl
            ? {
                downloadOverflow: async (meta) => {
                  if (meta.transferId !== screenshotDownload!.transferId) {
                    throw transferError("verification_failed", "Unexpected screenshot transfer ID.");
                  }
                  return downloadAndOpenBlob(
                    deps.serverBaseUrl!,
                    screenshotDownload!,
                    {
                      bytes: meta.bytes,
                      sha256: meta.sha256,
                      maxCipherBytes: screenshotDownload!.maxBytes + REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES,
                    },
                    deps.fetchBlob,
                  );
                },
              }
            : {}),
        });
        if (!materialized) {
          await cleanupScreenshotBlob();
          return;
        }
      } catch (err) {
        await cleanupScreenshotBlob();
        if (deps.assertWriteAlive && !deps.assertWriteAlive()) return;
        if (err instanceof PiiError) {
          logPiiFailure(err, { botId: reg.agentId, route: "local.computer.remote_screenshot", log: deps.log });
          deps.onPiiError?.(err);
          writePiiError(res, err);
          return;
        }
        return fail(
          500,
          "screenshot_failed",
          `Failed to save remote screenshot locally (${err instanceof Error ? err.message : "disk error"}).`,
        );
      }
    } else {
      void cleanupScreenshotBlob();
    }
    if (!res.destroyed && !res.writableEnded) writeJson(res, out.status, out.body as Record<string, unknown>);
    return;
  }

  const actorKey = reg.clone
    ? `clone:${reg.clone.parentAgentId}:${reg.clone.cloneHandle}`
    : (reg.agentId || "default");
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.once("close", onClose);
  try {
    const result = await executeComputerPayload(parsed, {
      actorKey,
      allowMutations,
      controller,
      isRemote: false,
      signal: abortController.signal,
      onOpTelemetry: deps?.onOpTelemetry,
    });
    if (!res.destroyed && !res.writableEnded) writeJson(res, result.status, result.body);
  } finally {
    res.off("close", onClose);
  }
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
    signal?: AbortSignal;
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
  const allowed = isValidBotPiiId(cmd.agentId)
    && (deps.isAllowedRemoteBot ? await deps.isAllowedRemoteBot(cmd.agentId) : false);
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
        if (inner.allowMutations !== true) {
          return {
            status: 403,
            body: {
              error: 'Voucher lacks write capability required for computer operation "push".',
              code: "permission_denied",
            },
          };
        }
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
            hint: "Use `alook computer run --machine <cm_id>`.",
          },
        };
      }
      const out = await executeComputerPayload(inner.payload, {
        actorKey: `remote:${cmd.agentId}:${cmd.sourceMachineId}`,
        allowMutations: inner.allowMutations === true,
        isRemote: true,
        controller: deps.computerController,
        signal: deps.signal,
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
      const verifiedHashes = isPlainObject(out.body) ? getVerifiedScreenshotHashes(out.body.success) : undefined;
      try {
        await inlineRemoteScreenshots(
          out.body,
          out.status === 200,
          overflowSpec
            ? {
                maxBytes: overflowSpec.maxBytes,
                upload: (bytes) => sealAndUploadBlob(deps.serverBaseUrl!, overflowSpec, bytes, deps.fetchBlob),
              }
            : undefined,
          verifiedHashes,
          deps.piiProxy
            ? async (bytes, filename) => {
                for (const subjectId of piiSubjects) {
                  await scanAttachmentForPii(deps.piiProxy!, subjectId, { bytes, filename });
                }
              }
            : undefined,
        );
      } catch (err) {
        return errorToHttpResult(err);
      }
      return out;
    },
  });
}
