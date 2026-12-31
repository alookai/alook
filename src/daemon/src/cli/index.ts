#!/usr/bin/env node
/**
 * `alook` — the agent-facing CLI.
 *
 * Built on commander; each subcommand is registered once and `-h` is auto-generated.
 *
 * OUTPUT CONTRACT (mandatory for EVERY agent-facing command): exactly one JSON
 * object on stdout, shape `{ success?, error?, hint? }`:
 *   - `success` carries the command's structured result;
 *   - `error` is a human-readable failure message (mutually exclusive with success);
 *   - `hint` is an optional "what to do next" recovery hint, surfaced when a
 *     rejected command carries one (e.g. `server join`'s owner-mismatch);
 *   - NULL fields are OMITTED, never printed (no wasted tokens).
 * There is no meaningful exit code — the process exits 0 and the JSON envelope is
 * the sole result channel.
 */
import { Command, CommanderError } from "commander";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkSupportedNodeVersion } from "./node-version.js";
import { readDaemonVersion } from "../version.js";
import { registerPlatformCommands } from "./platform.js";
import { registerScheduleCommands } from "./schedule.js";
import { registerUseCommands } from "./use.js";
import { registerPiiCommands } from "./pii.js";
import { registerCloneCommands } from "./clone.js";
import {
  CliError,
  type CliInputStream,
  type CliIo,
  decodeTextEscapes,
  getApi,
  printEnvelope,
  readLiteralInput,
  setApiForTesting,
} from "./cli-runtime.js";
import { registerMessageCommands } from "./cli-message-commands.js";
import {
  type LocalPageCoverCapturer,
  registerPageCommands,
  setLocalPageCoverCapturerForTesting,
} from "./cli-page-commands.js";
import { registerCommunityCommands } from "./cli-community-commands.js";
import { registerSettingCommands } from "./cli-setting-commands.js";
import { registerDaemonCommands, renderDaemonList } from "./cli-daemon-commands.js";
import { registerComputerCommands, setComputerRuntimeForTesting } from "./cli-computer-commands.js";
import { registerMailCommands } from "./cli-mail-commands.js";

export {
  decodeTextEscapes,
  renderDaemonList,
  setApiForTesting,
  setComputerRuntimeForTesting,
  setLocalPageCoverCapturerForTesting,
  type CliInputStream,
  type CliIo,
  type LocalPageCoverCapturer,
};

function isPlatformTriggerLocalInvocation(argv: readonly string[]): boolean {
  let i = argv[0] === "help" ? 1 : 0;
  const skipAgent = () => {
    while (i < argv.length) {
      if (argv[i] === "--agent") {
        i += 2;
        continue;
      }
      if (argv[i]!.startsWith("--agent=")) {
        i += 1;
        continue;
      }
      break;
    }
  };
  skipAgent();
  if (argv[i++] !== "platform") return false;
  skipAgent();
  if (argv[i++] !== "trigger") return false;
  skipAgent();
  return argv[i] === "local";
}

async function buildProgram(stdin: CliInputStream, argv: readonly string[]): Promise<Command> {
  const program = new Command("alook")
    .description(
      'Alook agent CLI — prints one JSON line {"success":{...}} or {"error":"...","hint":"..."} (run `<cmd> -h` or `<cmd> <subcmd> -h` for flags, schemas, limits, and examples)',
    )
    .version(readDaemonVersion(), "-V, --version", "output the daemon version")
    .exitOverride()
    .configureOutput({
      writeOut: () => {},
      writeErr: () => {},
    })
    .option("--agent <id>", "agent identity (or ALOOK_AGENT_ID env)");
  const baseParse = program.parseOptions.bind(program);
  program.parseOptions = (rawArgv: string[]) => {
    const saved = new Map<string, string>();
    const safe = [...rawArgv];
    for (let i = 0; i < safe.length; i += 1) {
      const tok = safe[i]!;
      if (tok === "--") break;
      if (tok === "--agent") i += 1;
      else if (tok.length > 2 && tok.startsWith("-V")) {
        const ph = `-\0v${i}`;
        saved.set(ph, tok);
        safe[i] = ph;
      }
    }
    const res = baseParse(safe);
    return { operands: res.operands.map((t) => saved.get(t) ?? t), unknown: res.unknown.map((t) => saved.get(t) ?? t) };
  };

  await registerPlatformCommands(
    program,
    getApi,
    printEnvelope,
    async (stdinOpts) => {
      const { BOT_FEEDBACK_MAX_BYTES } = await import("@alook/shared");
      return readLiteralInput({
        command: stdinOpts?.command ?? "platform feedback",
        stdinSelected: true,
        stdin,
        maxBytes: stdinOpts?.maxBytes ?? BOT_FEEDBACK_MAX_BYTES,
        ...(stdinOpts?.strictUtf8 ? { strictUtf8: true } : {}),
        ...(stdinOpts?.utf8ErrorLabel ? { utf8ErrorLabel: stdinOpts.utf8ErrorLabel } : {}),
      });
    },
    isPlatformTriggerLocalInvocation(argv)
      ? async (triggerCmd) => {
        const { registerLocalTriggerCommands } = await import("./cli-local-trigger-commands.js");
        registerLocalTriggerCommands(triggerCmd, stdin);
      }
      : undefined,
  );
  registerScheduleCommands(program, getApi, printEnvelope);
  registerUseCommands(program, printEnvelope);
  registerPiiCommands(program, printEnvelope);
  registerCloneCommands(program, printEnvelope);
  registerMessageCommands(program, stdin);
  registerPageCommands(program, stdin);
  registerCommunityCommands(program);
  registerSettingCommands(program, stdin);
  registerDaemonCommands(program, stdin);
  registerComputerCommands(program, stdin);
  registerMailCommands(program, stdin);

  return program;
}

export async function main(argv = process.argv.slice(2), io: CliIo = {}): Promise<number> {
  const stdin = io.stdin ?? (process.stdin as CliInputStream);
  const program = await buildProgram(stdin, argv);
  let internalExitCode = 0;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === "commander.helpDisplayed" || err.code === "commander.help") {
        // Human help is plain text; agent outcomes use one-line JSON.
        process.stdout.write(getHelpText(program, argv) + "\n");
      } else if (err.code === "commander.version") {
        process.stdout.write(`${readDaemonVersion()}\n`);
      } else if (err.code === "commander.unknownCommand") {
        printEnvelope({ error: `unknown command: ${argv.join(" ") || "(none)"}. Run \`alook help\`.` });
      } else if (err.code === "commander.unknownOption" && (err.message.includes("--remind-after") || err.message.includes("--follow") || err.message.includes("--unfollow"))) {
        printEnvelope({
          error: err.message,
          hint: 'Channel follow is now driven automatically by marks: use `message property set --target <msg_ref> --json \'{"type":"mark","value":true}\'` (pass `"blocked":true,"blockedBy":["@handle#NNNN"]` when waiting on a reply with reminders active, `"hold":true,"holdBy":["@handle#NNNN"]` to pause reminders when explicitly deferred, or `message property remove` when finished).',
        });
      } else {
        printEnvelope({ error: err.message });
      }
    } else if (err instanceof CliError) {
      printEnvelope({ error: err.message, hint: (err as { hint?: string }).hint });
    } else {
      // Upstream API errors (thrown by proxyServerApi) may carry a stable
      // `.code` and `.hint` — surface both so agent prompts can discriminate.
      printEnvelope({
        error: (err as Error).message,
        code: (err as { code?: string }).code,
        hint: (err as { hint?: string }).hint,
        platformDetails: (err as { platformDetails?: Record<string, unknown> }).platformDetails,
      });
    }
    // Public agent-facing commands keep their JSON-only result contract. The
    // two hidden replacement primitives additionally need a process status so
    // the parent helper can distinguish ready from bounded rollback failure.
    if (argv[0] === "daemon" && (argv[1] === "resume" || argv[1] === "replace" || argv[1] === "refresh-run")) {
      internalExitCode = 1;
    }
  }
  return internalExitCode;
}

function getHelpText(program: Command, argv: string[]): string {
  const args = argv.filter((a) => a !== "-h" && a !== "--help");
  const pathArgs = args[0] === "help" ? args.slice(1) : args;
  let cmd: Command = program;
  for (const arg of pathArgs) {
    if (arg.startsWith("-")) continue;
    const sub = cmd.commands.find((c) => c.name() === arg || c.aliases().includes(arg));
    if (sub) cmd = sub;
    else break;
  }
  let out = "";
  const prev = cmd.configureOutput();
  cmd.configureOutput({
    ...prev,
    writeOut: (str) => {
      out += str;
    },
  });
  try {
    cmd.outputHelp();
  } finally {
    cmd.configureOutput(prev);
  }
  return out.replace(/\n$/, "");
}

let isMainModule = false;
try {
  if (typeof process !== "undefined" && process.argv[1]) {
    isMainModule =
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  }
} catch {
  // Any realpath failure (argv[1] not a real file — worker threads, `node --eval`,
  // exotic sandboxes; or EACCES/EIO/ELOOP on a real path) falls through to not-main.
}

if (isMainModule) {
  const versionCheck = checkSupportedNodeVersion();
  if (!versionCheck.ok) {
    process.stderr.write(`${versionCheck.message}\n`);
    process.exit(1);
  }
  void main().then((code) => { process.stdout.write("", () => process.exit(code)); });
}
