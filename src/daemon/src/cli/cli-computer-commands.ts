import type { Command } from "commander";
import type { ComputerDriver } from "@alook/computer-driver";
import { LOCAL_COMPUTER_PATH } from "../credentials/local-paths.js";
import { silentCommand } from "./command-helpers.js";
import { createDaemonComputerDriver } from "./computer-driver-factory.js";
import { proxyAuthHeaders, tryResolveProxyEnv } from "./proxy-env.js";
import { CliError, type CliInputStream, printEnvelope, readLiteralInput } from "./cli-runtime.js";

const PROXY_COMPUTER_TIMEOUT_MS = 130_000;
const COMPUTER_STDIN_MAX_BYTES = 256 * 1024;
const VALID_BUTTONS = new Set(["left", "right", "middle"]);
const VALID_DIRECTIONS = new Set(["up", "down", "left", "right"]);

export interface ComputerCommandRuntime {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  createDriver?: () => Promise<ComputerDriver>;
}

let testRuntimeOverride: ComputerCommandRuntime | null = null;
export function setComputerRuntimeForTesting(runtime: ComputerCommandRuntime | null): void {
  testRuntimeOverride = runtime;
}

const omitUndefined = (obj: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

function parseIntOpt(raw: unknown, flag: string, min = 0): number | undefined {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new CliError(`computer: ${flag} must be an integer`);
  const val = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(val) || val < min) throw new CliError(`computer: ${flag} must be an integer >= ${min}`);
  return val;
}

function parseNumOpt(raw: unknown, flag: string, positive = false): number | undefined {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  if (!s) throw new CliError(`computer: ${flag} must be a finite number`);
  const val = Number(s);
  if (!Number.isFinite(val) || (positive && val <= 0)) {
    throw new CliError(`computer: ${flag} must be a ${positive ? "positive " : ""}finite number`);
  }
  return val;
}

function requireApp(opts: Record<string, unknown>, subcmd: string): string {
  const app = typeof opts.app === "string" ? opts.app.trim() : "";
  if (!app) throw new CliError(`computer ${subcmd}: --app <name> is required`);
  return app;
}

const buildSelector = (opts: Record<string, unknown>, subcmd: string) => omitUndefined({
  app: requireApp(opts, subcmd),
  windowId: opts.windowId !== undefined ? String(opts.windowId) : undefined,
  windowIndex: parseIntOpt(opts.windowIndex, "--window-index", 0),
});

const buildActionCommon = (opts: Record<string, unknown>, subcmd: string) => omitUndefined({
  ...buildSelector(opts, subcmd),
  restoreWindow: opts.restoreWindow === true ? true : undefined,
  fullTree: opts.fullTree === true ? true : undefined,
  noScreenshot: opts.screenshot === false ? true : undefined,
});

const buildElement = (opts: Record<string, unknown>) => omitUndefined({
  elementIndex: parseIntOpt(opts.elementIndex, "--element-index", 0),
  elementToken: opts.elementToken !== undefined ? String(opts.elementToken) : undefined,
  snapshotId: opts.snapshotId !== undefined ? String(opts.snapshotId) : undefined,
});

const buildCoords = (opts: Record<string, unknown>) => omitUndefined({
  captureId: opts.captureId !== undefined ? String(opts.captureId) : undefined,
  x: parseNumOpt(opts.x, "--x"),
  y: parseNumOpt(opts.y, "--y"),
});

async function readInlineOrStdin(
  opts: Record<string, unknown>,
  stdin: CliInputStream,
  subcmd: string,
  field: "value" | "text",
  stdinKey: "valueStdin" | "textStdin",
): Promise<string> {
  const useStdin = opts[stdinKey] === true;
  if (useStdin && opts[field] !== undefined) {
    throw new CliError(`computer ${subcmd}: --${field} and --${field}-stdin are mutually exclusive`);
  }
  const literal = useStdin
    ? await readLiteralInput({ command: `computer ${subcmd}`, stdinSelected: true, stdin, maxBytes: COMPUTER_STDIN_MAX_BYTES })
    : (opts[field] !== undefined ? String(opts[field]) : undefined);
  if (literal === undefined) throw new CliError(`computer ${subcmd}: --${field} <text> or --${field}-stdin is required`);
  return literal;
}

function attachEnvelopeError(error: unknown): Error {
  const err = error as { error?: unknown; message?: unknown; code?: unknown; hint?: unknown; details?: unknown };
  const msg =
    (typeof err?.error === "string" && err.error.trim())
    || (typeof err?.message === "string" && err.message.trim())
    || "computer command failed";
  const out = new Error(msg) as Error & { code?: string; hint?: string; platformDetails?: Record<string, unknown> };
  if (typeof err?.code === "string" && err.code) out.code = err.code;
  if (typeof err?.hint === "string" && err.hint) out.hint = err.hint;
  if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) {
    out.platformDetails = { details: err.details };
  }
  return out;
}

export async function dispatchComputerCommand(
  command: { op: string; params?: Record<string, unknown> },
  runtimeOverride?: ComputerCommandRuntime,
): Promise<unknown> {
  const runtime = runtimeOverride ?? testRuntimeOverride ?? {};
  const env = runtime.env ?? process.env;
  const proxyResult = tryResolveProxyEnv("ALOOK", env);

  if (proxyResult.ok) {
    const response = await (runtime.fetchImpl ?? fetch)(`${proxyResult.credentials.baseUrl}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: proxyAuthHeaders(proxyResult.credentials.voucher, { "content-type": "application/json" }),
      body: JSON.stringify(command),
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

  const driver = await (runtime.createDriver ?? (() => createDaemonComputerDriver(env)))();
  try {
    return await driver.execute(command);
  } catch (error) {
    throw attachEnvelopeError(error);
  } finally {
    await driver.dispose();
  }
}

function addCommonOpts(cmd: Command, groups: readonly ("selector" | "tail" | "element" | "coords")[]): Command {
  if (groups.includes("selector")) {
    cmd.option("--app <name>", "target application name, bundle id, or PID")
      .option("--window-id <id>", "target window id")
      .option("--window-index <n>", "target 0-based window index");
  }
  if (groups.includes("element")) {
    cmd.option("--element-index <n>", "0-based accessibility element index")
      .option("--element-token <token>", "snapshot-bound element token (s<snapshotId>:<index>)")
      .option("--snapshot-id <id>", "expected latest snapshot id for freshness check");
  }
  if (groups.includes("coords")) {
    cmd.option("--capture-id <id>", "expected screenshot capture id for coordinate actions")
      .option("--x <px>", "screen X coordinate")
      .option("--y <px>", "screen Y coordinate");
  }
  if (groups.includes("tail")) {
    cmd.option("--restore-window", "restore/focus target window when foreground input is required")
      .option("--full-tree", "return the full accessibility tree instead of a diff")
      .option("--no-screenshot", "skip capturing a post-action screenshot");
  }
  return cmd;
}

export function registerComputerCommands(program: Command, stdin: CliInputStream): void {
  const computer = silentCommand(
    program,
    "computer",
    "inspect and interact with local desktop applications via OS accessibility APIs",
  ).addHelpText("after", [
    "",
    "Examples:",
    "  alook computer status",
    "  alook computer apps",
    '  alook computer state --app "Notes" --query "Save" --no-screenshot',
    '  alook computer click --app "Notes" --element-token s1:4',
    '  printf "secret" | alook computer set-value --app "Notes" --element-index 2 --value-stdin',
  ].join("\n"));

  const runOp = (
    op: string,
    buildParams?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ) => async function (this: Command) {
    const params = buildParams ? omitUndefined(await buildParams(this.opts())) : undefined;
    printEnvelope({ success: await dispatchComputerCommand(params ? { op, params } : { op }) });
  };

  silentCommand(computer, "status", "show platform capabilities, permissions, and helper availability").action(runOp("status"));
  silentCommand(computer, "apps", "list running desktop applications").action(runOp("listApps"));
  silentCommand(computer, "launch", "launch a desktop application")
    .option("--app <name>", "application name, executable, or bundle id")
    .option("--no-activate", "launch without activating/bringing to front")
    .action(runOp("launchApp", (opts) => ({ app: requireApp(opts, "launch"), activate: opts.activate === false ? false : undefined })));
  silentCommand(computer, "windows", "list windows for an application")
    .option("--app <name>", "target application name, bundle id, or PID")
    .action(runOp("listWindows", (opts) => ({ app: requireApp(opts, "windows") })));

  addCommonOpts(silentCommand(computer, "state", "observe an application window's accessibility tree and optional screenshot"), ["selector", "tail"])
    .option("--query <text>", "filter accessibility tree lines by case-insensitive substring")
    .option("--max-elements <n>", "maximum elements to return")
    .option("--element-index <n>", "inspect a specific element index")
    .option("--screenshot-scale <n>", "screenshot scale factor")
    .option("--screenshot-max-edge <px>", "maximum screenshot edge in pixels")
    .option("--screenshot-format <fmt>", "screenshot format: png | jpeg")
    .option("--text-only", "return accessibility tree text only (skip screenshot)")
    .option("--display-only", "observe without updating tree-diff baseline")
    .action(runOp("observe", (opts) => {
      const format = opts.screenshotFormat !== undefined ? String(opts.screenshotFormat) : undefined;
      if (format !== undefined && format !== "png" && format !== "jpeg") {
        throw new CliError("computer state: --screenshot-format must be png or jpeg");
      }
      return {
        ...buildActionCommon(opts, "state"),
        query: opts.query !== undefined ? String(opts.query) : undefined,
        maxElements: parseIntOpt(opts.maxElements, "--max-elements", 1),
        elementIndex: parseIntOpt(opts.elementIndex, "--element-index", 0),
        screenshotScale: parseNumOpt(opts.screenshotScale, "--screenshot-scale", true),
        screenshotMaxEdge: parseIntOpt(opts.screenshotMaxEdge, "--screenshot-max-edge", 1),
        screenshotFormat: format,
        textOnly: opts.textOnly === true ? true : undefined,
        displayOnly: opts.displayOnly === true ? true : undefined,
      };
    }));

  addCommonOpts(silentCommand(computer, "click", "click an accessibility element or window coordinates"), ["selector", "element", "coords", "tail"])
    .option("--button <btn>", "mouse button: left | right | middle")
    .option("--clicks <n>", "click count (default 1)")
    .action(runOp("click", (opts) => {
      const button = opts.button !== undefined ? String(opts.button) : undefined;
      if (button !== undefined && !VALID_BUTTONS.has(button)) {
        throw new CliError("computer click: --button must be left, right, or middle");
      }
      return {
        ...buildActionCommon(opts, "click"),
        ...buildElement(opts),
        ...buildCoords(opts),
        button,
        clicks: parseIntOpt(opts.clicks, "--clicks", 1),
      };
    }));

  addCommonOpts(silentCommand(computer, "set-value", "set the value of an accessibility element"), ["selector", "element", "tail"])
    .option("--value <text>", "value to assign (mutually exclusive with --value-stdin)")
    .option("--value-stdin", "read the literal value from piped stdin (keeps secrets out of argv)")
    .action(runOp("setValue", async (opts) => ({
      ...buildActionCommon(opts, "set-value"),
      ...buildElement(opts),
      value: await readInlineOrStdin(opts, stdin, "set-value", "value", "valueStdin"),
    })));

  addCommonOpts(silentCommand(computer, "type", "type text into an element or focused window"), ["selector", "element", "tail"])
    .option("--text <text>", "text to type (mutually exclusive with --text-stdin)")
    .option("--text-stdin", "read literal text from piped stdin (keeps secrets out of argv)")
    .action(runOp("typeText", async (opts) => ({
      ...buildActionCommon(opts, "type"),
      ...buildElement(opts),
      text: await readInlineOrStdin(opts, stdin, "type", "text", "textStdin"),
    })));

  for (const [name, op, desc] of [
    ["press-key", "pressKey", "press a single key or key chord in an application"],
    ["hotkey", "hotkey", "send a keyboard shortcut to an application"],
  ] as const) {
    addCommonOpts(silentCommand(computer, name, desc), ["selector", "tail"])
      .option("--key <combo>", "key name or modifier combo (e.g. Enter, cmd+s)")
      .option("--allow-system-shortcut", "explicitly allow blocked OS system shortcuts")
      .action(runOp(op, (opts) => {
        const key = typeof opts.key === "string" ? opts.key : "";
        if (!key.trim()) throw new CliError(`computer ${name}: --key <combo> is required`);
        return {
          ...buildActionCommon(opts, name),
          key,
          allowSystemShortcut: opts.allowSystemShortcut === true ? true : undefined,
        };
      }));
  }

  addCommonOpts(silentCommand(computer, "scroll", "scroll an element or window directionally"), ["selector", "element", "coords", "tail"])
    .option("--direction <dir>", "scroll direction: up | down | left | right")
    .option("--amount <n>", "scroll step count")
    .action(runOp("scroll", (opts) => {
      const direction = typeof opts.direction === "string" ? opts.direction.trim() : "";
      if (!VALID_DIRECTIONS.has(direction)) throw new CliError("computer scroll: --direction must be up, down, left, or right");
      return {
        ...buildActionCommon(opts, "scroll"),
        ...buildElement(opts),
        ...buildCoords(opts),
        direction,
        amount: parseIntOpt(opts.amount, "--amount", 1),
      };
    }));

  addCommonOpts(silentCommand(computer, "wait", "poll until a window title, text, or element enabled predicate matches"), ["selector"])
    .option("--text <substring>", "wait until accessibility tree contains substring")
    .option("--enabled <indexOrText>", "wait until element index or matching line is enabled")
    .option("--window-title <substring>", "wait until window title contains substring")
    .option("--timeout <ms>", "maximum wait duration in milliseconds")
    .option("--poll-interval <ms>", "polling interval in milliseconds")
    .option("--stable-samples <n>", "consecutive matching samples required (1-5)")
    .action(runOp("wait", (opts) => {
      const rawEnabled = opts.enabled !== undefined ? String(opts.enabled).trim() : undefined;
      return {
        ...buildSelector(opts, "wait"),
        text: opts.text !== undefined ? String(opts.text) : undefined,
        enabled: rawEnabled === undefined ? undefined : (/^\d+$/.test(rawEnabled) ? Number.parseInt(rawEnabled, 10) : rawEnabled),
        windowTitle: opts.windowTitle !== undefined ? String(opts.windowTitle) : undefined,
        timeoutMs: parseIntOpt(opts.timeout, "--timeout", 1),
        pollIntervalMs: parseIntOpt(opts.pollInterval, "--poll-interval", 1),
        stableSamples: parseIntOpt(opts.stableSamples, "--stable-samples", 1),
      };
    }));
}
