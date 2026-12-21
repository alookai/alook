import type { Command } from "commander";
import type { ComputerBatchResult, ComputerDriver } from "@alook/computer-driver";
import { LOCAL_COMPUTER_PATH } from "../credentials/local-paths.js";
import { silentCommand } from "./command-helpers.js";
import { createDaemonComputerDriver } from "./computer-driver-factory.js";
import { proxyAuthHeaders, tryResolveProxyEnv } from "./proxy-env.js";
import { CliError, type CliInputStream, printEnvelope, readLiteralInput } from "./cli-runtime.js";

const PROXY_COMPUTER_TIMEOUT_MS = 130_000;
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

export async function dispatchComputerPayload(
  payload: unknown,
  runtimeOverride?: ComputerCommandRuntime,
): Promise<unknown> {
  const runtime = runtimeOverride ?? testRuntimeOverride ?? {};
  const env = runtime.env ?? process.env;
  const proxyResult = tryResolveProxyEnv("ALOOK", env);

  if (proxyResult.ok) {
    const response = await (runtime.fetchImpl ?? fetch)(`${proxyResult.credentials.baseUrl}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: proxyAuthHeaders(proxyResult.credentials.voucher, { "content-type": "application/json" }),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PROXY_COMPUTER_TIMEOUT_MS),
    });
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

  const { ComputerError, isKnownComputerOp } = await import("@alook/computer-driver");
  const isBatch = Array.isArray(payload) || (isPlainObject(payload) && "steps" in payload);

  let standaloneCommand: { op: string; params?: unknown } | null = null;
  if (!isBatch) {
    const cmd = isPlainObject(payload) ? payload : null;
    const op = typeof cmd?.op === "string" ? cmd.op.trim() : "";
    if (!op) throw new CliError('computer exec: payload must contain a non-empty string "op"');
    if (!isKnownComputerOp(op)) {
      throw attachEnvelopeError(
        new ComputerError("unsupported_operation", `Unknown computer operation "${op}".`, "Run `alook computer schema` to list supported operations."),
      );
    }
    standaloneCommand = "params" in cmd! ? { op, params: cmd!.params } : { op };
  }

  const driver = await (runtime.createDriver ?? (() => createDaemonComputerDriver(env)))();
  try {
    if (isBatch) {
      const steps = Array.isArray(payload) ? payload : (payload as { steps: unknown }).steps;
      const batch = await driver.executeBatch(steps as readonly { op: string; params?: unknown }[]);
      if (!batch.ok) throw batchFailureToEnvelope(batch);
      return batch;
    }
    return await driver.execute(standaloneCommand!);
  } catch (error) {
    throw attachEnvelopeError(error);
  } finally {
    await driver.dispose();
  }
}

export function registerComputerCommands(program: Command, stdin: CliInputStream): void {
  const computer = silentCommand(
    program,
    "computer",
    "inspect and interact with local desktop applications via OS accessibility APIs",
  ).addHelpText("after", [
    "",
    "Examples:",
    "  alook computer schema",
    "  alook computer schema click",
    "  alook computer exec status",
    '  alook computer exec observe --json \'{"app":"Notes","noScreenshot":true,"maxElements":50}\'',
    '  printf \'[{"op":"listApps"},{"op":"observe","params":{"app":"Notes","noScreenshot":true}}]\' | alook computer exec --stdin',
    "",
    "Notes:",
    "  Standalone CLI exits after each call (use a batch array for multi-step flows); daemon proxy keeps snapshot caches warm for 2m.",
    "  Bare elementIndex targets in a multi-step batch are only safe when earlier steps do not shift UI layout.",
  ].join("\n"));

  silentCommand(computer, "schema [op]", "show static operation schemas without starting any native helper")
    .action(async (op?: string) => {
      const { describeComputerSchema } = await import("@alook/computer-driver");
      try {
        printEnvelope({ success: describeComputerSchema(op) });
      } catch (error) {
        throw attachEnvelopeError(error);
      }
    });

  silentCommand(computer, "exec [op]", "execute a single computer operation or a JSON batch of operations")
    .option("--json <payload>", "JSON params (with <op>) or full command/batch payload (without <op>)")
    .option("--stdin", "read JSON payload from piped stdin (mutually exclusive with --json)")
    .action(async function (this: Command, op?: string) {
      const opts = this.opts() as { json?: string; stdin?: boolean };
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

      printEnvelope({ success: await dispatchComputerPayload(payload) });
    });
}
