import * as path from "node:path";
import type { Command } from "commander";
import type { ComputerDriver } from "@alook/computer-driver";
import { LOCAL_COMPUTER_PATH } from "../credentials/local-paths.js";
import { isValidLocalMachineId } from "../server/contract.js";
import { silentCommand } from "./command-helpers.js";
import { createDaemonComputerDriver } from "./computer-driver-factory.js";
import { proxyAuthHeaders, tryResolveProxyEnv } from "./proxy-env.js";
import { CliError, type CliInputStream, printEnvelope, readLiteralInput } from "./cli-runtime.js";

const PROXY_COMPUTER_TIMEOUT_MS = 105_000;
const REMOTE_PROXY_COMPUTER_TIMEOUT_MS = 35_000;
const COMPUTER_STDIN_MAX_BYTES = 128 * 1024;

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

function resolveCliLocalPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return raw;
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(trimmed);
}

function parseTimeoutOption(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 500) {
    throw new CliError("computer run: --timeout must be an integer >= 500 (milliseconds)");
  }
  return parsed;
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
    const isRemoteRun = target.isRemote && isPlainObject(payload) && payload.op === "run";
    const response = await (runtime.fetchImpl ?? fetch)(
      `${proxyResult.credentials.baseUrl}${LOCAL_COMPUTER_PATH}${target.query}`,
      {
        method: "POST",
        headers: proxyAuthHeaders(proxyResult.credentials.voucher, { "content-type": "application/json" }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(isRemoteRun ? REMOTE_PROXY_COMPUTER_TIMEOUT_MS : PROXY_COMPUTER_TIMEOUT_MS),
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
      "computer --machine <cm_id> requires the running bot's local daemon proxy",
      "Run from a daemon-managed bot or clone session, or omit --machine to run on this machine.",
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
    "control local or remote machines via Code-Act async JS (GUI, shell, files) and E2EE binary transfer",
  ).addHelpText("after", [
    "",
    "Examples:",
    "  alook computer schema --raw",
    "  alook computer run --stdin <<'EOF'",
    "  const snap = await c.observe({ app: 'Notes', noScreenshot: true, fullTree: true });",
    "  const btn = c.find(snap, { role: 'Button', text: 'New Note' });",
    "  if (btn) await c.click({ app: 'Notes', elementToken: btn.token });",
    "  return { count: snap.elementCount };",
    "  EOF",
    "  alook computer run --machine cm_1234 --code \"return await c.shell('uname -a')\"",
    "  alook computer pull ~/shot.png ./shot.png --machine cm_1234",
    "  alook computer push ./app.zip ~/app.zip --machine cm_1234 --mkdirp",
    "",
    "Notes:",
    "  Run `alook computer schema --raw` once to get the complete TypeScript `.d.ts` declaration for `c`.",
    "  Scripts execute as an async IIFE on the target daemon (1 E2EE RTT for remote `--machine`),",
    "  with `c.find`/`c.findAll`/`c.sleep` built in. Window actions skip post-action screenshots unless `screenshot: true`.",
    "  Passing `captureId` with `x`/`y` automatically maps screenshot pixels to OS screen coordinates.",
    "  Errors include `details.trace` (showing committed/unproven steps) and `details.latestSnapshot` for one-turn recovery.",
  ].join("\n"));

  silentCommand(computer, "schema", "print the TypeScript `.d.ts` declaration and limits for `computer run`")
    .option("--raw", "print raw `.d.ts` text instead of a JSON envelope")
    .action(async function (this: Command) {
      const opts = this.opts() as { raw?: boolean };
      const { describeComputerCodeActSchema } = await import("../credentials/computer-codeact-schema.js");
      const doc = describeComputerCodeActSchema();
      if (opts.raw) {
        process.stdout.write(`${doc.dts}\n`);
        return;
      }
      printEnvelope({ success: doc });
    });

  silentCommand(computer, "run", "execute an async JavaScript Code-Act script locally or on --machine <cm_id>")
    .option("--machine <id>", 'target online machine ID ("self" or "cm_<id>"; list via `platform machine --list`)')
    .option("--timeout <ms>", "script timeout in ms (local max 90000, remote max 25000)")
    .option("--code <js>", "inline JavaScript code (mutually exclusive with --file and --stdin)")
    .option("--file <path>", "read JavaScript code from a UTF-8 file (mutually exclusive with --code and --stdin)")
    .option("--stdin", "read JavaScript code from piped stdin (mutually exclusive with --code and --file)")
    .addHelpText("after", [
      "",
      "Notes:",
      "  Code runs inside an async IIFE (top-level `await` supported, optional `return`);",
      "  limits: 60 ops, 256 KiB result, 2 screenshots per run. Run `alook computer schema` for `c`.",
      "",
      "Examples:",
      '  alook computer run --code "return await c.listApps()"',
      "  alook computer run --machine cm_1234 --stdin <<'EOF'",
      "  const info = await c.hostInfo();",
      "  const ls = await c.listDir('~');",
      "  return { host: info.hostname, count: ls.entries.length };",
      "  EOF",
    ].join("\n"))
    .action(async function (this: Command) {
      const opts = this.opts() as {
        machine?: string;
        timeout?: string;
        code?: string;
        file?: string;
        stdin?: boolean;
      };
      const hasCode = opts.code !== undefined;
      const useStdin = opts.stdin === true;
      const filePath = typeof opts.file === "string" && opts.file.trim() ? opts.file : undefined;
      if (opts.file !== undefined && !filePath) {
        throw new CliError("computer run: --file <path> must be a non-empty file path");
      }
      if ([hasCode, useStdin, filePath !== undefined].filter(Boolean).length > 1) {
        throw new CliError("computer run: --code, --file, and --stdin are mutually exclusive");
      }
      const timeoutMs = parseTimeoutOption(opts.timeout);
      let code: string | undefined;
      if (useStdin || filePath !== undefined) {
        code = await readLiteralInput({
          command: "computer run",
          stdinSelected: useStdin,
          stdin,
          filePath,
          fileOption: "--file",
          maxBytes: COMPUTER_STDIN_MAX_BYTES,
          strictUtf8: true,
          utf8ErrorLabel: "valid UTF-8 JavaScript",
        });
      } else if (hasCode) {
        code = String(opts.code);
      }
      if (!code || !code.trim()) {
        throw new CliError("computer run: provide --code <js>, --file <path>, or --stdin");
      }
      const payload = {
        op: "run",
        params: {
          code,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
      };
      printEnvelope({ success: await dispatchComputerPayload(payload, undefined, { machine: opts.machine }) });
    });

  silentCommand(computer, "pull <remotePath> <localPath>", "download a file (up to 25 MiB, E2EE) from target machine to local disk")
    .option("--machine <id>", 'target online machine ID ("self" or "cm_<id>")')
    .option("--mkdirp", "create missing local parent directories")
    .action(async function (this: Command, remotePath: string, localPath: string) {
      const opts = this.opts() as { machine?: string; mkdirp?: boolean };
      const payload = {
        op: "pull",
        params: {
          path: remotePath,
          saveTo: resolveCliLocalPath(localPath),
          ...(opts.mkdirp ? { mkdirp: true } : {}),
        },
      };
      printEnvelope({ success: await dispatchComputerPayload(payload, undefined, { machine: opts.machine }) });
    });

  silentCommand(computer, "push <localPath> <remotePath>", "upload a local file (up to 25 MiB, E2EE) to target machine")
    .option("--machine <id>", 'target online machine ID ("self" or "cm_<id>")')
    .option("--mkdirp", "create missing remote parent directories")
    .action(async function (this: Command, localPath: string, remotePath: string) {
      const opts = this.opts() as { machine?: string; mkdirp?: boolean };
      const payload = {
        op: "push",
        params: {
          path: remotePath,
          fromPath: resolveCliLocalPath(localPath),
          ...(opts.mkdirp ? { mkdirp: true } : {}),
        },
      };
      printEnvelope({ success: await dispatchComputerPayload(payload, undefined, { machine: opts.machine }) });
    });
}
