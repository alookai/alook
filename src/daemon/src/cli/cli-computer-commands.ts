import type { Command } from "commander";
import type { ComputerBatchResult, ComputerDriver } from "@alook/computer-driver";
import {
  describeAllComputerSchemas,
  executeHostComputerOp,
  isHostComputerOp,
} from "../credentials/computer-host-ops.js";
import { LOCAL_COMPUTER_PATH } from "../credentials/local-paths.js";
import { isValidLocalMachineId } from "../server/contract.js";
import { silentCommand } from "./command-helpers.js";
import { createDaemonComputerDriver } from "./computer-driver-factory.js";
import { proxyAuthHeaders, tryResolveProxyEnv } from "./proxy-env.js";
import { CliError, type CliInputStream, printEnvelope, readLiteralInput } from "./cli-runtime.js";

const PROXY_COMPUTER_TIMEOUT_MS = 130_000;
const REMOTE_PROXY_COMPUTER_TIMEOUT_MS = 35_000;
const COMPUTER_STDIN_MAX_BYTES = 256 * 1024;

export interface ComputerCommandRuntime {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  createDriver?: () => Promise<ComputerDriver>;
}

let testRuntimeOverride: ComputerCommandRuntime | null = null;
export function setComputerRuntimeForTesting(runtime: ComputerCommandRuntime | null): void {
  testRuntimeOverride = runtime;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function attachEnvelopeError(error: unknown): Error {
  const err = error as {
    error?: unknown;
    message?: unknown;
    code?: unknown;
    hint?: unknown;
    details?: unknown;
    platformDetails?: unknown;
  };
  const msg =
    (typeof err?.error === "string" && err.error.trim())
    || (typeof err?.message === "string" && err.message.trim())
    || "computer command failed";
  const out = new Error(msg) as Error & { code?: string; hint?: string; platformDetails?: Record<string, unknown> };
  if (typeof err?.code === "string" && err.code) out.code = err.code;
  if (typeof err?.hint === "string" && err.hint) out.hint = err.hint;
  if (isPlainObject(err?.details)) {
    out.platformDetails = { details: err.details };
  } else if (isPlainObject(err?.platformDetails)) {
    out.platformDetails = err.platformDetails;
  }
  return out;
}

function batchFailureToEnvelope(batch: Extract<ComputerBatchResult, { ok: false }>): Error {
  return attachEnvelopeError({
    error: batch.error.message,
    code: batch.error.code,
    hint: batch.error.hint,
    details: {
      stoppedAt: batch.stoppedAt,
      completed: batch.completed,
      total: batch.total,
      steps: batch.steps,
    },
  });
}

function resolveMachineOption(raw?: string): { query: string; isRemote: boolean } {
  if (raw === undefined) return { query: "", isRemote: false };
  const clean = raw.trim();
  if (clean === "self") return { query: "?machine=self", isRemote: false };
  if (!isValidLocalMachineId(clean)) {
    throw Object.assign(new Error('--machine must be "self" or a valid machine ID (cm_<id>)'), {
      code: "invalid_machine",
    });
  }
  return { query: `?machine=${encodeURIComponent(clean)}`, isRemote: true };
}

export async function dispatchComputerPayload(
  payload: unknown,
  runtimeOverride?: ComputerCommandRuntime,
  options?: { machine?: string },
): Promise<unknown> {
  const runtime = runtimeOverride ?? testRuntimeOverride ?? {};
  const env = runtime.env ?? process.env;
  const target = resolveMachineOption(options?.machine);
  const proxyResult = tryResolveProxyEnv("ALOOK", env);

  if (proxyResult.ok) {
    const response = await (runtime.fetchImpl ?? fetch)(
      `${proxyResult.credentials.baseUrl}${LOCAL_COMPUTER_PATH}${target.query}`,
      {
        method: "POST",
        headers: proxyAuthHeaders(proxyResult.credentials.voucher, { "content-type": "application/json" }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(target.isRemote ? REMOTE_PROXY_COMPUTER_TIMEOUT_MS : PROXY_COMPUTER_TIMEOUT_MS),
      },
    );
    const text = await response.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      throw new Error(`computer proxy returned ${response.status} with non-JSON body`);
    }
    if (!response.ok) throw attachEnvelopeError(parsed ?? { message: `computer proxy failed (${response.status})` });
    return parsed?.success;
  }

  if (proxyResult.reason !== "missing_env") {
    throw new CliError(
      `computer: daemon proxy configuration is configured but unusable (${proxyResult.reason}); refusing standalone fallback`,
      "Check ALOOK_PROXY_CONFIG / ALOOK_PROXY_TOKEN_FILE or unset proxy environment variables for standalone usage.",
    );
  }

  if (target.isRemote) {
    throw new CliError(
      "computer exec --machine <cm_id> requires the running bot's local daemon proxy",
      "Run from a daemon-managed bot/clone session, or omit --machine to run on this machine.",
    );
  }

  const { COMPUTER_BATCH_MAX_STEPS, ComputerError, isKnownComputerOp } = await import("@alook/computer-driver");
  const isBatch = Array.isArray(payload) || (isPlainObject(payload) && "steps" in payload);

  if (!isBatch) {
    const cmd = isPlainObject(payload) ? payload : null;
    const op = typeof cmd?.op === "string" ? cmd.op.trim() : "";
    if (!op) throw new CliError('computer exec: payload must contain a non-empty string "op"');
    if (isHostComputerOp(op)) {
      try {
        return await executeHostComputerOp(op, cmd?.params);
      } catch (error) {
        throw attachEnvelopeError(error);
      }
    }
    if (!isKnownComputerOp(op)) {
      throw attachEnvelopeError(
        new ComputerError("unsupported_operation", `Unknown computer operation "${op}".`, "Run `alook computer schema` to list supported operations."),
      );
    }
    const standaloneCommand = "params" in cmd! ? { op, params: cmd!.params } : { op };
    const driver = await (runtime.createDriver ?? (() => createDaemonComputerDriver(env)))();
    try {
      return await driver.execute(standaloneCommand);
    } catch (error) {
      throw attachEnvelopeError(error);
    } finally {
      await driver.dispose();
    }
  }

  const steps = Array.isArray(payload) ? payload : (payload as { steps: unknown }).steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > COMPUTER_BATCH_MAX_STEPS) {
    throw attachEnvelopeError(
      new ComputerError("invalid_argument", `Computer batch must contain between 1 and ${COMPUTER_BATCH_MAX_STEPS} steps.`),
    );
  }
  const hasHostStep = steps.some((s) => isPlainObject(s) && typeof s.op === "string" && isHostComputerOp(s.op.trim()));
  if (!hasHostStep) {
    const driver = await (runtime.createDriver ?? (() => createDaemonComputerDriver(env)))();
    try {
      const batch = await driver.executeBatch(steps as readonly { op: string; params?: unknown }[]);
      if (!batch.ok) throw batchFailureToEnvelope(batch);
      return batch;
    } catch (error) {
      throw attachEnvelopeError(error);
    } finally {
      await driver.dispose();
    }
  }

  let driver: ComputerDriver | null = null;
  try {
    const completedSteps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < steps.length; i += 1) {
      const rawStep = steps[i];
      const op = isPlainObject(rawStep) && typeof rawStep.op === "string" ? rawStep.op.trim() : "";
      const params = isPlainObject(rawStep) ? rawStep.params : undefined;
      try {
        let result: unknown;
        if (isHostComputerOp(op)) {
          result = await executeHostComputerOp(op, params);
        } else if (isKnownComputerOp(op)) {
          driver ??= await (runtime.createDriver ?? (() => createDaemonComputerDriver(env)))();
          result = await driver.execute(params !== undefined ? { op, params } : { op });
        } else {
          throw new ComputerError("unsupported_operation", `Unknown computer operation "${op}".`);
        }
        completedSteps.push({ index: i, op, ok: true, result });
      } catch (error) {
        const mapped = attachEnvelopeError(error) as Error & { code?: string; hint?: string };
        completedSteps.push({ index: i, op, ok: false, error: { code: mapped.code ?? "accessibility_error", message: mapped.message } });
        throw attachEnvelopeError({
          error: mapped.message,
          code: mapped.code ?? "accessibility_error",
          hint: mapped.hint,
          details: { stoppedAt: i, completed: i, total: steps.length, steps: completedSteps },
        });
      }
    }
    return { ok: true, completed: steps.length, total: steps.length, steps: completedSteps };
  } finally {
    await driver?.dispose();
  }
}

export function registerComputerCommands(program: Command, stdin: CliInputStream): void {
  const computer = silentCommand(
    program,
    "computer",
    "inspect and control local or remote machines (shell, files, and desktop GUI over E2EE)",
  ).addHelpText("after", [
    "",
    "Examples:",
    "  alook computer schema",
    "  alook computer schema shell",
    "  alook computer schema click",
    "  alook computer exec hostInfo --machine cm_1234",
    '  alook computer exec shell --machine cm_1234 --json \'{"command":"uname -a && ls -la","cwd":"~"}\'',
    '  alook computer exec readFile --machine cm_1234 --json \'{"path":"~/project/README.md"}\'',
    '  alook computer exec captureDisplay --machine cm_1234 --json \'{"format":"jpeg","maxEdge":1280}\'',
    '  alook computer exec observe --json \'{"app":"Notes","noScreenshot":true,"maxElements":50}\'',
    '  printf \'[{"op":"hostInfo"},{"op":"listDir","params":{"path":"~"}}]\' | alook computer exec --machine cm_1234 --stdin',
    "",
    "Notes:",
    "  List online machines with `alook platform machine --list` and target one with `--machine <cm_id>` (zero cloud storage, E2EE).",
    "  Target machines only need a lightweight running daemon (no AI CLI or model keys required); remote screenshots return to a local temp file.",
    "  Standalone CLI exits after each call (use a batch array for multi-step flows); daemon proxy keeps GUI snapshot caches warm for 2m.",
  ].join("\n"));

  silentCommand(computer, "schema [op]", "show static operation schemas (GUI + host shell/fs) without starting any helper")
    .action(async (op?: string) => {
      try {
        printEnvelope({ success: await describeAllComputerSchemas(op) });
      } catch (error) {
        throw attachEnvelopeError(error);
      }
    });

  silentCommand(computer, "exec [op]", "execute a single computer operation or JSON batch locally or on --machine <cm_id>")
    .option("--machine <id>", 'target online machine ID ("self" or "cm_<id>"; list via `platform machine --list`)')
    .option("--json <payload>", "JSON params (with <op>) or full command/batch payload (without <op>)")
    .option("--stdin", "read JSON payload from piped stdin (mutually exclusive with --json)")
    .action(async function (this: Command, op?: string) {
      const opts = this.opts() as { machine?: string; json?: string; stdin?: boolean };
      const hasJson = opts.json !== undefined;
      const useStdin = opts.stdin === true;
      if (hasJson && useStdin) {
        throw new CliError("computer exec: --json and --stdin are mutually exclusive");
      }

      let rawJson: string | undefined;
      if (useStdin) {
        rawJson = await readLiteralInput({
          command: "computer exec",
          stdinSelected: true,
          stdin,
          maxBytes: COMPUTER_STDIN_MAX_BYTES,
          strictUtf8: true,
        });
      } else if (hasJson) {
        rawJson = String(opts.json);
      }

      let parsed: unknown;
      if (rawJson !== undefined) {
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          throw new CliError("computer exec: payload must be valid JSON");
        }
      }

      const trimmedOp = typeof op === "string" ? op.trim() : "";
      let payload: unknown;
      if (trimmedOp) {
        if (rawJson === undefined) {
          payload = { op: trimmedOp };
        } else {
          if (!isPlainObject(parsed)) {
            throw new CliError(`computer exec ${trimmedOp}: payload must be a JSON object of operation params`);
          }
          payload = { op: trimmedOp, params: parsed };
        }
      } else {
        if (rawJson === undefined) {
          throw new CliError("computer exec: provide <op>, --json <payload>, or --stdin");
        }
        if (!Array.isArray(parsed) && !(isPlainObject(parsed) && ("op" in parsed || "steps" in parsed))) {
          throw new CliError('computer exec: payload must be a command object {"op":...}, {"steps":[...]}, or a JSON array of commands');
        }
        payload = parsed;
      }

      printEnvelope({ success: await dispatchComputerPayload(payload, undefined, { machine: opts.machine }) });
    });
}
