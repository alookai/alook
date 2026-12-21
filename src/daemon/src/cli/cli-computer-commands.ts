import type { Command } from "commander";
import type { ComputerCommand, ComputerDriver } from "@alook/computer-driver";
import { LOCAL_COMPUTER_PATH } from "../credentials/local-paths.js";
import { silentCommand } from "./command-helpers.js";
import { createDaemonComputerDriver } from "./computer-driver-factory.js";
import { proxyAuthHeaders, resolveProxyEnv } from "./proxy-env.js";
import {
  CliError,
  type CliInputStream,
  printEnvelope,
  readLiteralInput,
} from "./cli-runtime.js";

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

function parseIntOption(raw: unknown, flag: string, min = 0): number | undefined {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new CliError(`computer: ${flag} must be an integer`);
  const value = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CliError(`computer: ${flag} must be an integer >= ${min}`);
  }
  return value;
}

function parseNumberOption(raw: unknown, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new CliError(`computer: ${flag} must be a finite number`);
  return value;
}

function requireApp(opts: Record<string, unknown>, subcmd: string): string {
  const app = typeof opts.app === "string" ? opts.app.trim() : "";
  if (!app) throw new CliError(`computer ${subcmd}: --app <name> is required`);
  return app;
}

function buildActionCommon(opts: Record<string, unknown>, subcmd: string): Record<string, unknown> {
  const windowIndex = parseIntOption(opts.windowIndex, "--window-index", 0);
  return {
    app: requireApp(opts, subcmd),
    ...(opts.windowId !== undefined ? { windowId: String(opts.windowId) } : {}),
    ...(windowIndex !== undefined ? { windowIndex } : {}),
    ...(opts.restoreWindow === true ? { restoreWindow: true } : {}),
    ...(opts.fullTree === true ? { fullTree: true } : {}),
    ...(opts.screenshot === false ? { noScreenshot: true } : {}),
  };
}

function buildElementTarget(opts: Record<string, unknown>): Record<string, unknown> {
  const elementIndex = parseIntOption(opts.elementIndex, "--element-index", 0);
  return {
    ...(elementIndex !== undefined ? { elementIndex } : {}),
    ...(opts.elementToken !== undefined ? { elementToken: String(opts.elementToken) } : {}),
    ...(opts.snapshotId !== undefined ? { snapshotId: String(opts.snapshotId) } : {}),
  };
}

function attachEnvelopeError(error: unknown): Error {
  const err = error as {
    message?: unknown;
    code?: unknown;
    hint?: unknown;
    details?: unknown;
  };
  const out = new Error(
    typeof err?.message === "string" && err.message.trim() ? err.message : "computer command failed",
  ) as Error & { code?: string; hint?: string; platformDetails?: Record<string, unknown> };
  if (typeof err?.code === "string" && err.code) out.code = err.code;
  if (typeof err?.hint === "string" && err.hint) out.hint = err.hint;
  if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) {
    out.platformDetails = { details: err.details };
  }
  return out;
}

export async function dispatchComputerCommand(
  command: ComputerCommand,
  runtimeOverride?: ComputerCommandRuntime,
): Promise<unknown> {
  const runtime = runtimeOverride ?? testRuntimeOverride ?? {};
  const env = runtime.env ?? process.env;
  const proxyEnv = resolveProxyEnv("ALOOK", env);

  if (proxyEnv) {
    const fetchImpl = runtime.fetchImpl ?? fetch;
    const response = await fetchImpl(`${proxyEnv.baseUrl}${LOCAL_COMPUTER_PATH}`, {
      method: "POST",
      headers: proxyAuthHeaders(proxyEnv.voucher, { "content-type": "application/json" }),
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
    if (!response.ok) {
      throw attachEnvelopeError(parsed ?? { message: `computer proxy failed (${response.status})` });
    }
    return parsed?.success;
  }

  const createDriver = runtime.createDriver ?? (() => createDaemonComputerDriver(env));
  const driver = await createDriver();
  try {
    return await driver.execute(command);
  } catch (error) {
    throw attachEnvelopeError(error);
  } finally {
    await driver.dispose();
  }
}

function addSelectorOptions(cmd: Command): Command {
  return cmd
    .option("--app <name>", "target application name, bundle id, or PID")
    .option("--window-id <id>", "target window id")
    .option("--window-index <n>", "target 0-based window index");
}

function addActionTailOptions(cmd: Command): Command {
  return cmd
    .option("--restore-window", "restore/focus target window when foreground input is required")
    .option("--full-tree", "return the full accessibility tree instead of a diff")
    .option("--no-screenshot", "skip capturing a post-action screenshot");
}

function addElementTargetOptions(cmd: Command): Command {
  return cmd
    .option("--element-index <n>", "0-based accessibility element index")
    .option("--element-token <token>", "snapshot-bound element token (s<snapshotId>:<index>)")
    .option("--snapshot-id <id>", "expected latest snapshot id for freshness check");
}

export function registerComputerCommands(program: Command, stdin: CliInputStream): void {
  const computer = silentCommand(
    program,
    "computer",
    "inspect and interact with local desktop applications via OS accessibility APIs",
  ).addHelpText(
    "after",
    [
      "",
      "Examples:",
      "  alook computer status",
      "  alook computer apps",
      '  alook computer state --app "Notes" --query "Save" --no-screenshot',
      '  alook computer click --app "Notes" --element-token s1:4',
      '  printf "secret" | alook computer set-value --app "Notes" --element-index 2 --value-stdin',
    ].join("\n"),
  );

  const run = (buildCommand: (opts: Record<string, unknown>) => Promise<ComputerCommand> | ComputerCommand) =>
    async function (this: Command) {
      const command = await buildCommand(this.opts());
      printEnvelope({ success: await dispatchComputerCommand(command) });
    };

  silentCommand(computer, "status", "show platform capabilities, permissions, and helper availability")
    .action(run(() => ({ op: "status" })));

  silentCommand(computer, "apps", "list running desktop applications")
    .action(run(() => ({ op: "listApps" })));

  silentCommand(computer, "launch", "launch a desktop application")
    .option("--app <name>", "application name, executable, or bundle id")
    .option("--no-activate", "launch without activating/bringing to front")
    .action(run((opts) => ({
      op: "launchApp",
      params: {
        app: requireApp(opts, "launch"),
        ...(opts.activate === false ? { activate: false } : {}),
      },
    })));

  silentCommand(computer, "windows", "list windows for an application")
    .option("--app <name>", "target application name, bundle id, or PID")
    .action(run((opts) => ({
      op: "listWindows",
      params: { app: requireApp(opts, "windows") },
    })));

  addActionTailOptions(addSelectorOptions(
    silentCommand(computer, "state", "observe an application window's accessibility tree and optional screenshot"),
  ))
    .option("--query <text>", "filter accessibility tree lines by case-insensitive substring")
    .option("--max-elements <n>", "maximum elements to return")
    .option("--element-index <n>", "inspect a specific element index")
    .option("--screenshot-scale <n>", "screenshot scale factor")
    .option("--screenshot-max-edge <px>", "maximum screenshot edge in pixels")
    .option("--screenshot-format <fmt>", "screenshot format: png | jpeg")
    .option("--text-only", "return accessibility tree text only (skip screenshot)")
    .option("--display-only", "observe without updating tree-diff baseline")
    .action(run((opts) => {
      const maxElements = parseIntOption(opts.maxElements, "--max-elements", 1);
      const elementIndex = parseIntOption(opts.elementIndex, "--element-index", 0);
      const screenshotScale = parseNumberOption(opts.screenshotScale, "--screenshot-scale");
      const screenshotMaxEdge = parseIntOption(opts.screenshotMaxEdge, "--screenshot-max-edge", 1);
      const format = opts.screenshotFormat !== undefined ? String(opts.screenshotFormat) : undefined;
      if (format !== undefined && format !== "png" && format !== "jpeg") {
        throw new CliError("computer state: --screenshot-format must be png or jpeg");
      }
      return {
        op: "observe",
        params: {
          ...buildActionCommon(opts, "state"),
          ...(opts.query !== undefined ? { query: String(opts.query) } : {}),
          ...(maxElements !== undefined ? { maxElements } : {}),
          ...(elementIndex !== undefined ? { elementIndex } : {}),
          ...(screenshotScale !== undefined ? { screenshotScale } : {}),
          ...(screenshotMaxEdge !== undefined ? { screenshotMaxEdge } : {}),
          ...(format !== undefined ? { screenshotFormat: format } : {}),
          ...(opts.textOnly === true ? { textOnly: true } : {}),
          ...(opts.displayOnly === true ? { displayOnly: true } : {}),
        },
      } as ComputerCommand;
    }));

  addActionTailOptions(addElementTargetOptions(addSelectorOptions(
    silentCommand(computer, "click", "click an accessibility element or window coordinates"),
  )))
    .option("--capture-id <id>", "expected screenshot capture id for coordinate clicks")
    .option("--x <px>", "screen X coordinate")
    .option("--y <px>", "screen Y coordinate")
    .option("--button <btn>", "mouse button: left | right | middle")
    .option("--clicks <n>", "click count (default 1)")
    .action(run((opts) => {
      const x = parseNumberOption(opts.x, "--x");
      const y = parseNumberOption(opts.y, "--y");
      const clicks = parseIntOption(opts.clicks, "--clicks", 1);
      const button = opts.button !== undefined ? String(opts.button) : undefined;
      if (button !== undefined && button !== "left" && button !== "right" && button !== "middle") {
        throw new CliError("computer click: --button must be left, right, or middle");
      }
      return {
        op: "click",
        params: {
          ...buildActionCommon(opts, "click"),
          ...buildElementTarget(opts),
          ...(opts.captureId !== undefined ? { captureId: String(opts.captureId) } : {}),
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(button !== undefined ? { button } : {}),
          ...(clicks !== undefined ? { clicks } : {}),
        },
      } as ComputerCommand;
    }));

  addActionTailOptions(addElementTargetOptions(addSelectorOptions(
    silentCommand(computer, "set-value", "set the value of an accessibility element"),
  )))
    .option("--value <text>", "value to assign (mutually exclusive with --value-stdin)")
    .option("--value-stdin", "read the literal value from piped stdin (keeps secrets out of argv)")
    .action(run(async (opts) => {
      const useStdin = opts.valueStdin === true;
      if (useStdin && opts.value !== undefined) {
        throw new CliError("computer set-value: --value and --value-stdin are mutually exclusive");
      }
      const value = useStdin
        ? await readLiteralInput({
            command: "computer set-value",
            stdinSelected: true,
            stdin,
            maxBytes: COMPUTER_STDIN_MAX_BYTES,
          })
        : (opts.value !== undefined ? String(opts.value) : undefined);
      if (value === undefined) {
        throw new CliError("computer set-value: --value <text> or --value-stdin is required");
      }
      return {
        op: "setValue",
        params: {
          ...buildActionCommon(opts, "set-value"),
          ...buildElementTarget(opts),
          value,
        },
      } as ComputerCommand;
    }));

  addActionTailOptions(addElementTargetOptions(addSelectorOptions(
    silentCommand(computer, "type", "type text into an element or focused window"),
  )))
    .option("--text <text>", "text to type (mutually exclusive with --text-stdin)")
    .option("--text-stdin", "read literal text from piped stdin (keeps secrets out of argv)")
    .action(run(async (opts) => {
      const useStdin = opts.textStdin === true;
      if (useStdin && opts.text !== undefined) {
        throw new CliError("computer type: --text and --text-stdin are mutually exclusive");
      }
      const text = useStdin
        ? await readLiteralInput({
            command: "computer type",
            stdinSelected: true,
            stdin,
            maxBytes: COMPUTER_STDIN_MAX_BYTES,
          })
        : (opts.text !== undefined ? String(opts.text) : undefined);
      if (text === undefined) {
        throw new CliError("computer type: --text <text> or --text-stdin is required");
      }
      return {
        op: "typeText",
        params: {
          ...buildActionCommon(opts, "type"),
          ...buildElementTarget(opts),
          text,
        },
      } as ComputerCommand;
    }));

  const registerKeySubcmd = (name: "press-key" | "hotkey", op: "pressKey" | "hotkey", desc: string) => {
    addActionTailOptions(addSelectorOptions(silentCommand(computer, name, desc)))
      .option("--key <combo>", "key name or modifier combo (e.g. Enter, cmd+s)")
      .option("--allow-system-shortcut", "explicitly allow blocked OS system shortcuts")
      .action(run((opts) => {
        const key = typeof opts.key === "string" ? opts.key : "";
        if (!key.trim()) throw new CliError(`computer ${name}: --key <combo> is required`);
        return {
          op,
          params: {
            ...buildActionCommon(opts, name),
            key,
            ...(opts.allowSystemShortcut === true ? { allowSystemShortcut: true } : {}),
          },
        } as ComputerCommand;
      }));
  };

  registerKeySubcmd("press-key", "pressKey", "press a single key or key chord in an application");
  registerKeySubcmd("hotkey", "hotkey", "send a keyboard shortcut to an application");

  addActionTailOptions(addElementTargetOptions(addSelectorOptions(
    silentCommand(computer, "scroll", "scroll an element or window directionally"),
  )))
    .option("--direction <dir>", "scroll direction: up | down | left | right")
    .option("--amount <n>", "scroll step count")
    .option("--capture-id <id>", "expected screenshot capture id for coordinate scroll")
    .option("--x <px>", "screen X coordinate")
    .option("--y <px>", "screen Y coordinate")
    .action(run((opts) => {
      const direction = typeof opts.direction === "string" ? opts.direction.trim() : "";
      if (!["up", "down", "left", "right"].includes(direction)) {
        throw new CliError("computer scroll: --direction must be up, down, left, or right");
      }
      const amount = parseIntOption(opts.amount, "--amount", 1);
      const x = parseNumberOption(opts.x, "--x");
      const y = parseNumberOption(opts.y, "--y");
      return {
        op: "scroll",
        params: {
          ...buildActionCommon(opts, "scroll"),
          ...buildElementTarget(opts),
          direction,
          ...(amount !== undefined ? { amount } : {}),
          ...(opts.captureId !== undefined ? { captureId: String(opts.captureId) } : {}),
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
        },
      } as ComputerCommand;
    }));

  addSelectorOptions(
    silentCommand(computer, "wait", "poll until a window title, text, or element enabled predicate matches"),
  )
    .option("--text <substring>", "wait until accessibility tree contains substring")
    .option("--enabled <indexOrText>", "wait until element index or matching line is enabled")
    .option("--window-title <substring>", "wait until window title contains substring")
    .option("--timeout <ms>", "maximum wait duration in milliseconds")
    .option("--poll-interval <ms>", "polling interval in milliseconds")
    .option("--stable-samples <n>", "consecutive matching samples required (1-5)")
    .action(run((opts) => {
      const timeoutMs = parseIntOption(opts.timeout, "--timeout", 1);
      const pollIntervalMs = parseIntOption(opts.pollInterval, "--poll-interval", 1);
      const stableSamples = parseIntOption(opts.stableSamples, "--stable-samples", 1);
      let enabled: number | string | undefined;
      if (opts.enabled !== undefined) {
        const raw = String(opts.enabled).trim();
        enabled = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : raw;
      }
      return {
        op: "wait",
        params: {
          app: requireApp(opts, "wait"),
          ...(opts.windowId !== undefined ? { windowId: String(opts.windowId) } : {}),
          ...(parseIntOption(opts.windowIndex, "--window-index", 0) !== undefined
            ? { windowIndex: parseIntOption(opts.windowIndex, "--window-index", 0) }
            : {}),
          ...(opts.text !== undefined ? { text: String(opts.text) } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(opts.windowTitle !== undefined ? { windowTitle: String(opts.windowTitle) } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
          ...(stableSamples !== undefined ? { stableSamples } : {}),
        },
      } as ComputerCommand;
    }));
}
