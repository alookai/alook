import type { Command } from "commander";
import { LOCAL_TRIGGERS_PATH } from "../credentials/local-paths.js";
import { LOCAL_TRIGGER_LIMITS as L, parseDurationSeconds, validateIntRange } from "../triggers/types.js";
import { CliError, type CliInputStream, printEnvelope, readLiteralInput, resolveTargetArg } from "./cli-runtime.js";
import { silentCommand } from "./command-helpers.js";
import { requestLocalProxyJson } from "./proxy-env.js";

const DEFAULT_PROXY_TIMEOUT_MS = 15_000;
const TO_RANGE = `${L.minTimeoutSec}s..${L.maxTimeoutSec}s`;
const CMD_PREFIX = "platform trigger local";
const PRIORITY_RULE =
  "Prefer built-in `platform trigger --providers` first; use `platform trigger local` only when unsupported.";
const READ_ONLY_RULE =
  "Recommend read-only checks only: inspect state/files/APIs and return `{ fire: true, prompt }` to wake "
  + "the bot when action is needed, rather than mutating state silently inside the watcher script.";

const SCRIPT_CONTRACT_HELP = [
  "",
  `Priority: ${PRIORITY_RULE}`,
  `Design: ${READ_ONLY_RULE}`,
  "",
  "TypeScript Contract (single-file self-contained ESM default export; Node built-ins; cwd = ctx.cwd):",
  "  export default async function run(ctx: {",
  "    triggerId: string; name: string; now: string; cwd: string;",
  "    manual: boolean; state: Record<string, unknown>; signal: AbortSignal;",
  "  }): Promise<null | undefined",
  "    | { fire: false; state?: Record<string, unknown>; summary?: string }",
  "    | { fire: true; prompt: string; payload?: unknown; dedupeKey?: string;",
  "        state?: Record<string, unknown>; summary?: string }>",
  "",
  "Rules & Workflow (test --file <path> -> create -> start):",
  "  - Silent: null/undefined/{ fire: false, state? } (no wake). Wake: { fire: true, prompt, ... }.",
  "  - Dedupe: matching dedupeKey suppresses repeated scheduled wakes (still saves state; ignored in test).",
  "  - Bounds: interval 60s..30d (units s/m/h/d), timeout 5s..300s (default 30s);",
  "            source/state <= 64 KiB, prompt/payload <= 16 KiB.",
  "  - Environment: Alook CLI and credentials are not available inside trigger scripts.",
  "  - Auto-pause: 5 consecutive errors/timeouts set paused_failures; fix & run `start` to resume.",
  "  - Scheduling: `create --start` waits 1 interval before tick 1 unless `start --immediate` or `test`.",
  "  - Persistence: enabled triggers resume on schedule after restarts; stopped/paused triggers stay stopped.",
  "",
  "Example:",
  "  import { statSync } from 'node:fs';",
  "  export default async function run(ctx) {",
  "    const m = statSync('/path/to/file').mtimeMs;",
  "    if (m === ctx.state.lastMtime) return { fire: false };",
  "    return { fire: true, prompt: 'File changed.', dedupeKey: String(m), state: { lastMtime: m } };",
  "  }",
].join("\n");

const parseInterval = (raw: string) => validateIntRange(
  parseDurationSeconds(raw, "--interval"), `${CMD_PREFIX}: --interval`,
  L.minIntervalSec, L.maxIntervalSec, "Pass --interval 1m (60s) or larger.",
);
const parseTimeout = (raw: string) => validateIntRange(
  parseDurationSeconds(raw, "--timeout"), `${CMD_PREFIX}: --timeout`, L.minTimeoutSec, L.maxTimeoutSec,
);
const readScriptSource = (command: string, o: { file?: string; stdin?: boolean }, stdin: CliInputStream) =>
  readLiteralInput({
    command, stdinSelected: o.stdin === true, stdin,
    filePath: o.file, fileOption: "--file", maxBytes: L.sourceMaxBytes,
  });

const requestProxy = (
  endpointPath: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  body?: unknown,
  timeoutMs = DEFAULT_PROXY_TIMEOUT_MS,
): Promise<unknown> => requestLocalProxyJson({ commandLabel: CMD_PREFIX, endpointPath, method, body, timeoutMs });

const enc = (id: string) => encodeURIComponent(id.trim());

function idCommand(
  parent: Command, name: string, description: string,
  run: (id: string, opts: Record<string, unknown>) => Promise<unknown>,
): Command {
  const cmd = silentCommand(parent, `${name} [id]`, description).option("--id <id>", "local trigger id (lt_...)");
  cmd.action(async (positionalId?: string) => {
    const opts = cmd.opts<Record<string, unknown>>();
    const id = resolveTargetArg(positionalId, opts.id as string | undefined, "--id", `${CMD_PREFIX} ${name}`);
    printEnvelope({ success: await run(id, opts) });
  });
  return cmd;
}

const addCommonScriptOptions = (cmd: Command, timeoutHelp: string) => cmd
  .option("--timeout <duration>", timeoutHelp)
  .option("--file <path>", "read TypeScript script from local file (<= 64 KiB)")
  .option("--stdin", "read TypeScript script from non-TTY stdin (<= 64 KiB)");

function buildMetaPayload(o: Record<string, unknown>, source?: string): Record<string, unknown> {
  return {
    ...(o.name !== undefined ? { name: o.name } : {}),
    ...(o.description !== undefined ? { description: o.description } : {}),
    ...(o.interval !== undefined ? { intervalSec: parseInterval(String(o.interval)) } : {}),
    ...(o.timeout !== undefined ? { timeoutSec: parseTimeout(String(o.timeout)) } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(o.start === true ? { start: true } : {}),
    ...(o.resetState === true ? { resetState: true } : {}),
  };
}

export function registerLocalTriggerCommands(triggerCmd: Command, stdin: CliInputStream): void {
  const local = silentCommand(
    triggerCmd,
    "local",
    "manage local TypeScript triggers when no built-in provider fits "
      + "(create|update|start|stop|delete|status|test; interval 60s..30d)",
  ).addHelpText("after", [
    "",
    "When to use:",
    `  - ${PRIORITY_RULE}`,
    `  - ${READ_ONLY_RULE}`,
    "  - Use `platform trigger local` for local files, git repos, SQLite DBs, or unsupported polling APIs.",
    "  - Workflow: `test --file <path>` -> `create` -> `start` (see `platform trigger local create -h`).",
  ].join("\n"));

  const create = addCommonScriptOptions(
    silentCommand(local, "create", "register a local TypeScript trigger (stopped unless --start)")
      .requiredOption("--name <name>", "short trigger name (max 80 chars)")
      .requiredOption("--interval <duration>", "run interval 60s..30d (units s/m/h/d, e.g. 60s, 1m, 1h, 7d)")
      .option("--description <text>", "optional description (max 400 chars)")
      .option("--start", "start after registering (waits 1 interval before tick 1; use start --immediate for now)"),
    `timeout ${TO_RANGE} (default ${L.defaultTimeoutSec}s)`,
  ).addHelpText("after", SCRIPT_CONTRACT_HELP);
  create.action(async () => {
    const o = create.opts<Record<string, unknown>>();
    const source = await readScriptSource(`${CMD_PREFIX} create`, o, stdin);
    if (source === undefined) {
      throw new CliError(
        `${CMD_PREFIX} create: provide trigger TypeScript source via --file <path> or --stdin`,
        "Run `alook platform trigger local create -h` to see the script template.",
      );
    }
    printEnvelope({ success: await requestProxy(LOCAL_TRIGGERS_PATH, "POST", buildMetaPayload(o, source)) });
  });

  const update = addCommonScriptOptions(
    silentCommand(local, "update [id]", "update a trigger's metadata, schedule, or script (applies live if running)")
      .option("--id <id>", "local trigger id (lt_...)")
      .option("--name <name>", "new trigger name")
      .option("--interval <duration>", "new run interval 60s..30d (e.g. 1m, 5m, 7d)")
      .option("--description <text>", "new description (empty string clears it)")
      .option("--reset-state", "clear persisted trigger state and last dedupe key"),
    `new timeout ${TO_RANGE} (omitting keeps current)`,
  );
  update.action(async (positionalId?: string) => {
    const o = update.opts<Record<string, unknown>>();
    const id = resolveTargetArg(positionalId, o.id as string | undefined, "--id", `${CMD_PREFIX} update`);
    const patch = buildMetaPayload(o, await readScriptSource(`${CMD_PREFIX} update`, o, stdin));
    if (!Object.keys(patch).length) throw new CliError(`${CMD_PREFIX} update: provide at least one field`);
    printEnvelope({ success: await requestProxy(`${LOCAL_TRIGGERS_PATH}/${enc(id)}`, "PATCH", patch) });
  });

  const testCmd = addCommonScriptOptions(
    silentCommand(local, "test [id]", "dry-run a trigger or draft script (--file/--stdin) safely")
      .option("--id <id>", "registered local trigger id (lt_...)")
      .option("--name <name>", "optional display name when testing a draft script")
      .option("--deliver", "actually wake the bot if the script returns { fire: true }")
      .option("--commit-state", "persist returned state when testing a registered trigger"),
    `override timeout ${TO_RANGE} (defaults to trigger timeout or ${L.defaultTimeoutSec}s)`,
  ).addHelpText(
    "after",
    "\nNotes: manual tests do not alter scheduler runCount/lastStatus; --commit-state requires <id>.\n"
      + "See `platform trigger local create -h` for the TypeScript script contract.",
  );
  testCmd.action(async (positionalId?: string) => {
    const o = testCmd.opts<Record<string, unknown>>();
    const timeoutSec = o.timeout !== undefined ? parseTimeout(String(o.timeout)) : undefined;
    const source = await readScriptSource(`${CMD_PREFIX} test`, o, stdin);
    const hasId = Boolean(positionalId?.trim() || (o.id as string | undefined)?.trim());
    if (hasId === (source !== undefined)) {
      throw new CliError(
        hasId
          ? `${CMD_PREFIX} test: pass either a trigger id or --file/--stdin, not both`
          : `${CMD_PREFIX} test: pass a registered trigger id or a draft script via --file/--stdin`,
      );
    }
    if (!hasId && o.commitState === true) {
      throw new CliError(`${CMD_PREFIX} test: --commit-state requires a registered trigger id`);
    }
    const waitMs = (timeoutSec ?? L.maxTimeoutSec) * 1000 + DEFAULT_PROXY_TIMEOUT_MS;
    const id = hasId
      ? resolveTargetArg(positionalId, o.id as string | undefined, "--id", `${CMD_PREFIX} test`)
      : undefined;
    const path = id ? `${LOCAL_TRIGGERS_PATH}/${enc(id)}/test` : `${LOCAL_TRIGGERS_PATH}/test`;
    const body = {
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      ...(o.deliver === true ? { deliver: true } : {}),
      ...(hasId
        ? (o.commitState === true ? { commitState: true } : {})
        : { source, ...(o.name !== undefined ? { name: o.name } : {}) }),
    };
    printEnvelope({ success: await requestProxy(path, "POST", body, waitMs) });
  });

  const statusCmd = silentCommand(local, "status [id]", "list all triggers or inspect one trigger's detail/state")
    .alias("list")
    .option("--id <id>", "local trigger id (lt_...)")
    .option("--source", "include persisted TypeScript source when inspecting a single trigger");
  statusCmd.action(async (positionalId?: string) => {
    const o = statusCmd.opts<{ id?: string; source?: boolean }>();
    if (!positionalId?.trim() && !o.id?.trim()) {
      if (o.source === true) throw new CliError(`${CMD_PREFIX} status: --source requires a trigger id`);
      return printEnvelope({ success: await requestProxy(LOCAL_TRIGGERS_PATH, "GET") });
    }
    const id = resolveTargetArg(positionalId, o.id, "--id", `${CMD_PREFIX} status`);
    const suffix = o.source === true ? "?source=1" : "";
    printEnvelope({ success: await requestProxy(`${LOCAL_TRIGGERS_PATH}/${enc(id)}${suffix}`, "GET") });
  });

  idCommand(local, "start", "start a stopped local trigger's schedule", (id, opts) =>
    requestProxy(`${LOCAL_TRIGGERS_PATH}/${enc(id)}/start`, "POST", opts.immediate === true ? { immediate: true } : {}),
  ).option("--immediate", "run tick 1 immediately instead of waiting one full interval");
  idCommand(local, "stop", "stop a running local trigger (keeps code, metadata, and state)", (id) =>
    requestProxy(`${LOCAL_TRIGGERS_PATH}/${enc(id)}/stop`, "POST"),
  );
  idCommand(local, "delete", "stop and permanently delete a local trigger and its state", (id) =>
    requestProxy(`${LOCAL_TRIGGERS_PATH}/${enc(id)}`, "DELETE"),
  );
}
