import * as path from "node:path";
import type { Command } from "commander";
import type { ComputerDriver } from "@alook/computer-driver";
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

function resolveCliLocalPath(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return raw;
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(trimmed);
}

function resolveLocalTransferPathsInStep(step: unknown): unknown {
  if (!isPlainObject(step) || !isPlainObject(step.params)) return step;
  const op = typeof step.op === "string" ? step.op.trim() : "";
  if ((op === "readFile" || op === "captureDisplay") && step.params.saveTo !== undefined) {
    return { ...step, params: { ...step.params, saveTo: resolveCliLocalPath(step.params.saveTo) } };
  }
  if (op === "writeFile" && step.params.fromPath !== undefined) {
    return { ...step, params: { ...step.params, fromPath: resolveCliLocalPath(step.params.fromPath) } };
  }
  return step;
}

function resolveLocalTransferPathsInPayload(payload: unknown): unknown {
  if (Array.isArray(payload)) return payload.map(resolveLocalTransferPathsInStep);
  if (isPlainObject(payload) && Array.isArray(payload.steps)) {
    return { ...payload, steps: payload.steps.map(resolveLocalTransferPathsInStep) };
  }
  return resolveLocalTransferPathsInStep(payload);
}

export async function dispatchComputerPayload(
  payload: unknown,
  runtimeOverride?: ComputerCommandRuntime,
  options?: { machine?: string },
): Promise<unknown> {
  payload = resolveLocalTransferPathsInPayload(payload);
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
      "Run from a daemon-managed bot/clone/workbench session, or omit --machine to run on this machine.",
    );
  }

  const { createLazyComputerDriverController, executeComputerPayload } = await import(
    "../credentials/proxy-local-computer.js"
  );
  const controller = createLazyComputerDriverController(
    runtime.createDriver ?? (() => createDaemonComputerDriver(env)),
    1,
  );
  try {
    const result = await executeComputerPayload(payload, {
      actorKey: "standalone",
      allowMutations: true,
      controller,
    });
    if (result.status !== 200) throw attachEnvelopeError(result.body);
    return result.body.success;
  } finally {
    await controller.dispose();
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
    '  alook computer exec readFile --machine cm_1234 --json \'{"path":"~/project/README.md"}\'',
    '  alook computer exec readFile --machine cm_1234 --json \'{"path":"~/shot.png","saveTo":"./shot.png"}\'',
    '  alook computer exec writeFile --machine cm_1234 --json \'{"path":"~/app.zip","fromPath":"./app.zip","mkdirp":true}\'',
    "  alook computer exec shell --machine cm_1234 --stdin <<'EOF'\n  {\"command\":\"node -e \\\"console.log('ok')\\\"\",\"cwd\":\"~/project\"}\n  EOF",
    '  alook computer exec captureDisplay --machine cm_1234 --json \'{"format":"png","maxEdge":1280,"saveTo":"./screen.png"}\'',
    '  alook computer exec observe --json \'{"app":"Notes","noScreenshot":true,"maxElements":50}\'',
    '  printf \'[{"op":"hostInfo"},{"op":"listDir","params":{"path":"~"}}]\' | alook computer exec --machine cm_1234 --stdin',
    "",
    "Notes:",
    "  Use `--stdin <<'EOF'` for `shell` or `writeFile` payloads with quotes/newlines to avoid shell-escaping errors.",
    "  Use `readFile` with `saveTo` / `writeFile` with `fromPath` to transfer binary or large files (up to 25 MiB) over E2EE without flooding stdout.",
    "  List online machines with `alook platform machine --list` and target one with `--machine <cm_id>` (zero cloud plaintext, E2EE).",
    "  Target machines only need a lightweight running daemon (no AI CLI or model keys required); screenshots save to a local temp file (or `saveTo`) identically locally and remotely.",
    "  Standalone CLI exits after each call (use a batch array for multi-step flows); daemon proxy keeps GUI snapshot caches warm for 2m.",
  ].join("\n"));

  silentCommand(computer, "schema [op]", "show compact op catalog (default), one op's full schema (`schema <op>`), or `--full`")
    .option("--full", "include full params/returns/examples for every operation")
    .action(async function (this: Command, op?: string) {
      const opts = this.opts() as { full?: boolean };
      try {
        const { describeAllComputerSchemas } = await import("../credentials/computer-host-ops.js");
        printEnvelope({ success: await describeAllComputerSchemas(op, { full: opts.full === true }) });
      } catch (error) {
        throw attachEnvelopeError(error);
      }
    });

  silentCommand(computer, "exec [op]", "execute a single computer operation or JSON batch locally or on --machine <cm_id>")
    .option("--machine <id>", 'target online machine ID ("self" or "cm_<id>"; list via `platform machine --list`)')
    .option("--json <payload>", "JSON params (with <op>) or full command/batch payload (without <op>)")
    .option("--stdin", "read JSON payload from piped stdin (mutually exclusive with --json)")
    .addHelpText("after", [
      "",
      "Examples:",
      '  alook computer exec observe --json \'{"app":"Notes","noScreenshot":true}\'',
      "  alook computer exec shell --machine cm_1234 --stdin <<'EOF'\n  {\"command\":\"uname -a && ls -la\",\"cwd\":\"~\"}\n  EOF",
    ].join("\n"))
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
