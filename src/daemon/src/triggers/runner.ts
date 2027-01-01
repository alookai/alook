import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFormattedTokens, transform } from "sucrase";
import { applyNonInteractiveGitEnv, killProcessTree, spawnAgentProcess } from "@alook/agent-driver/host";
import { readPrivateRegularFile, writePrivateTextExclusive } from "../cli/private-json-file.js";
import { clampTimeoutMs, scrubStrictChildEnv } from "../util/security.js";
import { isPlainObject, LOCAL_TRIGGER_LIMITS as L, LocalTriggerError } from "./types.js";

const KILL_GRACE_MS = 2_000;
const SOFT_ABORT_LEAD_MS = 500;
const WINDOWS_SOFT_ABORT_LEAD_MS = 1_500;
const MIN_SOFT_ABORT_DELAY_MS = 50;
const MAX_RESULT_FILE_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 1_000;
const invalidResult = (msg: string, hint?: string) => new LocalTriggerError("invalid_result", 422, msg, hint);
const writePrivate = (p: string, data: string) => writePrivateTextExclusive(p, data);

export function computeSoftAbortDeadlineMs(
  startedAtMs: number,
  timeoutMs: number,
  platform: NodeJS.Platform = process.platform,
): number {
  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs);
  const rawLead = platform === "win32" ? WINDOWS_SOFT_ABORT_LEAD_MS : SOFT_ABORT_LEAD_MS;
  const lead = Math.min(rawLead, Math.floor(effectiveTimeoutMs / 2));
  return startedAtMs + Math.max(MIN_SOFT_ABORT_DELAY_MS, effectiveTimeoutMs - lead);
}

export interface ValidatedTriggerOutcome {
  fire: boolean;
  prompt?: string;
  payload?: unknown;
  dedupeKey?: string;
  summary?: string;
  hasState: boolean;
  state?: Record<string, unknown>;
}

type FailureKind = "timeout" | "runtime_error" | "invalid_result" | "aborted";
export type TriggerExecutionResult =
  | { ok: true; outcome: ValidatedTriggerOutcome; durationMs: number; stdout: string; stderr: string }
  | { ok: false; kind: FailureKind; error: string; durationMs: number; stdout: string; stderr: string };

export interface ExecuteTriggerScriptInput {
  triggerId: string;
  name: string;
  compiledScriptPath?: string;
  compiledSource?: string;
  cwd: string;
  manual: boolean;
  state: Record<string, unknown>;
  timeoutMs: number;
  nowIso?: string;
  signal?: AbortSignal;
  baseEnv?: Readonly<Record<string, string | undefined>>;
}

function hasDefaultExport(esmCode: string): boolean {
  const lines = getFormattedTokens(esmCode, { transforms: [] }).split("\n").slice(1);
  const toks: Array<[string, string]> = [];
  for (const line of lines) {
    const m = /^\S+\s+(\S+)\s+(\S*)/.exec(line);
    if (m) toks.push([m[1]!, m[2]!]);
  }
  for (let i = 0; i < toks.length; i += 1) {
    if (toks[i]![0] !== "export") continue;
    const prev = i > 0 ? toks[i - 1]![0] : "";
    if (prev === "." || prev === "?.") continue;
    const next = toks[i + 1];
    if (!next) continue;
    if (next[0] === "default") return true;
    if (next[0] === "{") {
      for (let j = i + 2; j < toks.length && toks[j]![0] !== "}"; j += 1) {
        const [lbl, raw] = toks[j]!;
        const prevRaw = j > i + 2 ? toks[j - 1]![1] : "";
        const nextLbl = toks[j + 1]?.[0];
        const isDefault = (lbl === "default" || lbl === "name") && raw === "default";
        if (isDefault && (nextLbl === "," || nextLbl === "}")) return true;
        if (prevRaw === "as" && (isDefault || raw === '"default"' || raw === "'default'")) return true;
      }
    }
  }
  return false;
}

export function compileTriggerSource(source: string): string {
  const bytes = Buffer.byteLength(source, "utf8");
  if (!bytes || !source.trim()) {
    throw new LocalTriggerError("invalid_source", 400, "Trigger TypeScript source must not be empty");
  }
  if (bytes > L.sourceMaxBytes) {
    throw new LocalTriggerError("invalid_source", 413, `Trigger source (${bytes}B) exceeds ${L.sourceMaxBytes}B limit`);
  }
  let code: string;
  try {
    code = transform(source, { transforms: ["typescript"], disableESTransforms: true }).code;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new LocalTriggerError(
      "invalid_source", 400, `Invalid TypeScript trigger source: ${detail.slice(0, 300)}`,
      "Ensure valid TypeScript ESM with `export default async function run(ctx) { ... }`.",
    );
  }
  if (!hasDefaultExport(code)) {
    throw new LocalTriggerError(
      "invalid_source",
      400,
      "Trigger script must export a default function",
      "Export a default function: export default async function run(ctx) { ... }.",
    );
  }
  return code;
}

export function buildTriggerChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  extra?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = scrubStrictChildEnv(baseEnv, extra);
  applyNonInteractiveGitEnv(env, platform);
  return env;
}

function boundedJson(value: unknown, label: string, maxBytes: number): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = undefined;
  }
  if (serialized === undefined) throw invalidResult(`Trigger ${label} must be JSON-serializable`);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) throw invalidResult(`Trigger ${label} (${bytes}B) exceeds ${maxBytes}B limit`);
  return JSON.parse(serialized);
}

function boundedString(raw: unknown, label: string, maxBytes: number, required: boolean): string | undefined {
  if (raw === undefined) {
    if (required) throw invalidResult(`Trigger result.${label} is required`);
    return undefined;
  }
  if (typeof raw !== "string") throw invalidResult(`Trigger result.${label} must be a string`);
  const trimmed = raw.trim();
  if (required && !trimmed) throw invalidResult(`Trigger result.${label} must be non-empty`);
  const bytes = Buffer.byteLength(trimmed, "utf8");
  if (bytes > maxBytes) throw invalidResult(`Trigger result.${label} (${bytes}B) exceeds ${maxBytes}B`);
  return trimmed || undefined;
}

export function validateTriggerReturnValue(raw: unknown): ValidatedTriggerOutcome {
  if (raw === null || raw === undefined) return { fire: false, hasState: false };
  if (!isPlainObject(raw) || typeof raw.fire !== "boolean") {
    throw invalidResult(
      "Trigger must return null, undefined, { fire: false, ... }, or { fire: true, prompt, ... }",
      'Return null/{ fire: false } when silent, or { fire: true, prompt: "..." } to wake the bot.',
    );
  }
  const hasState = Object.prototype.hasOwnProperty.call(raw, "state") && raw.state !== undefined;
  let state: Record<string, unknown> | undefined;
  if (hasState) {
    if (!isPlainObject(raw.state)) throw invalidResult("Trigger result.state must be a plain JSON object");
    state = boundedJson(raw.state, "state", L.stateMaxBytes) as Record<string, unknown>;
  }
  const summary = boundedString(raw.summary, "summary", L.summaryMaxBytes, false);
  if (!raw.fire) return { fire: false, ...(summary ? { summary } : {}), hasState, ...(hasState ? { state } : {}) };
  const prompt = boundedString(raw.prompt, "prompt", L.promptMaxBytes, true)!;
  const payload = Object.prototype.hasOwnProperty.call(raw, "payload") && raw.payload !== undefined
    ? boundedJson(raw.payload, "payload", L.payloadMaxBytes) : undefined;
  const dedupeKey = raw.dedupeKey !== undefined
    ? boundedString(raw.dedupeKey, "dedupeKey", L.dedupeKeyMaxBytes, true) : undefined;
  return {
    fire: true,
    prompt,
    ...(payload !== undefined ? { payload } : {}),
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(summary ? { summary } : {}),
    hasState,
    ...(hasState ? { state } : {}),
  };
}

const HARNESS = `import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const rf = process.env.ALOOK_TRIGGER_RESULT_FILE;
const mf = process.env.ALOOK_TRIGGER_META_FILE;
delete process.env.ALOOK_TRIGGER_RESULT_FILE;
delete process.env.ALOOK_TRIGGER_META_FILE;
const msg = (e) => {
  if (e instanceof Error) return e.message || e.name;
  try { return String(e); } catch { return "non-stringifiable error"; }
};
const save = (p) => {
  try {
    const raw = JSON.stringify(p);
    if (Buffer.byteLength(raw, "utf8") > ${MAX_RESULT_FILE_BYTES}) {
      const err = JSON.stringify({ ok: false, kind: "invalid_result", error: "result_too_large" });
      writeFileSync(rf, err, { mode: 0o600 });
      return;
    }
    writeFileSync(rf, raw, { mode: 0o600 });
  } catch (e) {
    const err = JSON.stringify({ ok: false, kind: "invalid_result", error: msg(e) });
    writeFileSync(rf, err, { mode: 0o600 });
  }
};
const quit = (c) => {
  setTimeout(() => process.exit(c), 200).unref?.();
  process.stdout.write("", () => process.stderr.write("", () => process.exit(c)));
};
(async () => {
  const m = JSON.parse(readFileSync(mf, "utf8"));
  const ac = new AbortController();
  let soft;
  try {
    const mod = await import(pathToFileURL(m.scriptPath).href);
    if (typeof mod?.default !== "function") {
      save({ ok: false, kind: "invalid_result", error: "Trigger module must export a default function" });
      return quit(0);
    }
    const { triggerId, name, now, cwd, manual, state } = m;
    const softDelay = Math.max(${MIN_SOFT_ABORT_DELAY_MS}, m.softDeadlineMs - Date.now());
    soft = setTimeout(() => ac.abort(new Error("Trigger timeout")), softDelay);
    const value = await mod.default(Object.freeze({ triggerId, name, now, cwd, manual, state, signal: ac.signal }));
    if (typeof value === "function" || typeof value === "symbol") {
      save({
        ok: false,
        kind: "invalid_result",
        error: "Trigger must return null, undefined, or a plain result object",
      });
      return quit(0);
    }
    save({ ok: true, value: value === undefined ? null : value });
    quit(0);
  } catch (e) {
    save({ ok: false, kind: ac.signal.aborted ? "timeout" : "runtime_error", error: msg(e) });
    quit(0);
  } finally {
    clearTimeout(soft);
  }
})().catch((e) => {
  save({ ok: false, kind: "runtime_error", error: msg(e) });
  quit(1);
});`;

function collectCapped(stream: NodeJS.ReadableStream | null | undefined, maxBytes: number): () => string {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  stream?.on("data", (chunk: Buffer | string) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const take = Math.min(buf.byteLength, maxBytes - total);
    if (take > 0) {
      chunks.push(take === buf.byteLength ? buf : buf.subarray(0, take));
      total += take;
    }
    if (take < buf.byteLength) truncated = true;
  });
  return () => Buffer.concat(chunks).toString("utf8") + (truncated ? "\n...(truncated)" : "");
}

type ResultEnvelope =
  | { ok: true; value: unknown }
  | { ok: false; kind: "timeout" | "runtime_error" | "invalid_result"; error: string };

export function resolveTimedOutError(timeoutMs: number, envelope: ResultEnvelope | null): string {
  return envelope && !envelope.ok && envelope.kind === "timeout"
    ? envelope.error
    : `Trigger timed out after ${timeoutMs}ms`;
}

function readResultEnvelope(resultFile: string): ResultEnvelope | null {
  const file = readPrivateRegularFile(resultFile, MAX_RESULT_FILE_BYTES);
  if (!file.ok) {
    if (file.reason === "not_found") return null;
    const msg = file.reason === "not_regular"
      ? "Trigger result path is not a regular file"
      : file.reason === "too_large"
        ? "Trigger return payload exceeded maximum envelope size"
        : "Trigger returned malformed or unreadable result envelope";
    return { ok: false, kind: "invalid_result", error: msg };
  }
  try {
    const parsed = JSON.parse(file.text) as Record<string, unknown>;
    if (parsed.ok === true) return { ok: true, value: parsed.value };
    const kind = parsed.kind === "invalid_result" || parsed.kind === "timeout" ? parsed.kind : "runtime_error";
    const error = typeof parsed.error === "string" && parsed.error.trim()
      ? parsed.error.trim().slice(0, MAX_ERROR_CHARS) : "Trigger execution failed";
    return { ok: false, kind, error };
  } catch {
    return { ok: false, kind: "invalid_result", error: "Trigger returned malformed or unreadable result envelope" };
  }
}

export async function executeTriggerScript(input: ExecuteTriggerScriptInput): Promise<TriggerExecutionResult> {
  const startedAt = Date.now();
  if (input.signal?.aborted) {
    return { ok: false, kind: "aborted", error: "Trigger execution cancelled", durationMs: 0, stdout: "", stderr: "" };
  }
  const runDir = mkdtempSync(join(tmpdir(), "alook-lt-"));
  if (process.platform !== "win32") chmodSync(runDir, 0o700);
  const harnessPath = join(runDir, "harness.mjs");
  const metaPath = join(runDir, "meta.json");
  const resultPath = join(runDir, "result.json");
  try {
    const scriptPath = input.compiledSource !== undefined ? join(runDir, "draft.mjs") : input.compiledScriptPath;
    if (input.compiledSource !== undefined) writePrivate(scriptPath!, input.compiledSource);
    writePrivate(harnessPath, HARNESS);
    writePrivate(metaPath, JSON.stringify({
      triggerId: input.triggerId,
      name: input.name,
      scriptPath,
      cwd: input.cwd,
      manual: input.manual,
      state: input.state,
      softDeadlineMs: computeSoftAbortDeadlineMs(startedAt, input.timeoutMs),
      now: input.nowIso ?? new Date(startedAt).toISOString(),
    }));
    const env = buildTriggerChildEnv(input.baseEnv, {
      ALOOK_TRIGGER_ID: input.triggerId,
      ALOOK_TRIGGER_NAME: input.name,
      ALOOK_TRIGGER_META_FILE: metaPath,
      ALOOK_TRIGGER_RESULT_FILE: resultPath,
    });
    const child = spawnAgentProcess(process.execPath, ["--no-warnings", harnessPath], {
      cwd: input.cwd, env, stdin: "ignore",
    });
    const readStdout = collectCapped(child.stdout, L.stdioMaxBytes);
    const readStderr = collectCapped(child.stderr, L.stdioMaxBytes);
    let timedOut = false;
    let aborted = false;
    let killPromise: Promise<void> | null = null;
    const stopChild = () => (killPromise ??= child.pid
      ? killProcessTree(child.pid, { graceMs: KILL_GRACE_MS }).catch(() => {}) : Promise.resolve());
    const onAbort = () => {
      aborted = true;
      void stopChild();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    const hardTimer = setTimeout(() => {
      timedOut = true;
      void stopChild();
    }, clampTimeoutMs(input.timeoutMs));
    type ExitInfo = { code: number | null; signal: NodeJS.Signals | null; spawnErr?: Error };
    const exitInfo = await new Promise<ExitInfo>((resolve) => {
      child.once("error", (spawnErr) => resolve({ code: null, signal: null, spawnErr }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(hardTimer);
    input.signal?.removeEventListener("abort", onAbort);
    // Always tear down any remaining grandchild processes in the child's process group/job object.
    await stopChild();

    const durationMs = Math.max(0, Date.now() - startedAt);
    const stdout = readStdout();
    const stderr = readStderr();
    const fail = (kind: FailureKind, error: string): TriggerExecutionResult => ({
      ok: false, kind, error: error.slice(0, MAX_ERROR_CHARS), durationMs, stdout, stderr,
    });
    if (aborted || input.signal?.aborted) return fail("aborted", "Trigger execution cancelled");
    if (timedOut) return fail("timeout", resolveTimedOutError(input.timeoutMs, readResultEnvelope(resultPath)));
    if (exitInfo.spawnErr) return fail("runtime_error", `Failed to start trigger: ${exitInfo.spawnErr.message}`);
    const envelope = readResultEnvelope(resultPath);
    if (!envelope) {
      const tail = stderr.trim().split("\n").pop()?.trim();
      const desc = `code=${String(exitInfo.code)}, signal=${String(exitInfo.signal)}`;
      return fail("runtime_error", `Trigger exited (${desc}) without result${tail ? `: ${tail}` : ""}`);
    }
    if (!envelope.ok) return fail(envelope.kind, envelope.error);
    try {
      return { ok: true, outcome: validateTriggerReturnValue(envelope.value), durationMs, stdout, stderr };
    } catch (error) {
      return fail("invalid_result", error instanceof Error ? error.message : String(error));
    }
  } finally {
    try {
      rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}
