import type { Command } from "commander";
import type { DaemonInfo } from "./daemon-start.js";
import { parseDaemonInstallSource } from "./daemon-install-source.js";
import { silentCommand } from "./command-helpers.js";
import { CliError, type CliInputStream, printEnvelope } from "./cli-runtime.js";
import { consumeEnvVarCaseInsensitive } from "@alook/shared/child-env";

function relTime(ms: number | null, nowMs: number): string {
  if (ms == null) return "—";
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (s < 60) return `just now (${s}s)`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/**
 * Render `daemon list` as a human table (C2/C3). Columns: ID (pass to `daemon
 * stop <id>`), AGENTS (`running/total` — how many manager-owned sessions are
 * live vs total bots bound to the machine), LAST ACTIVE, PID, STATE. Data is
 * per-daemon since C0 (each row reads its own daemon's status.json), so no
 * multi-daemon caveat.
 * NO machine key / hash prefix (credential stays out of human view, red line 2).
 */
export function renderDaemonList(daemons: DaemonInfo[], nowMs: number = Date.now()): string {
  if (daemons.length === 0) return "No daemons running on this machine.";
  const header = ["ID", "AGENTS", "LAST ACTIVE", "PID", "STATE"];
  const rows = daemons.map((d) => [
    d.id,
    // `running/total`: e.g. "2/8" = 2 live, 8 bound. "—" if no snapshot.
    d.agents == null ? "—" : `${d.running ?? 0}/${d.agents}`,
    relTime(d.lastActiveMs, nowMs),
    String(d.pid),
    d.alive ? "● running" : "○ dead",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  return [fmt(header), ...rows.map(fmt)].join("\n");
}

function parseInstallSourceOption(rawInstallSource: string | undefined) {
  if (rawInstallSource === undefined) return undefined;
  const installSource = parseDaemonInstallSource(rawInstallSource);
  if (!installSource) {
    throw new CliError("invalid --install-source value; expected 'npm' or 'managed-slot'");
  }
  return installSource;
}

async function resolveMachineKeyOption(
  localOpts: Record<string, unknown>,
  envMachineKey: string | undefined,
  stdin: CliInputStream | undefined,
  missingError: string,
): Promise<string> {
  if (localOpts.credentialStdin === true) {
    const { readCredentialFromStdin } = await import("./daemon-bootstrap-exchange.js");
    return (await readCredentialFromStdin(stdin as NodeJS.ReadableStream | undefined)).machineKey;
  }
  const machineKey = (localOpts.machineKey as string | undefined) ?? envMachineKey;
  if (!machineKey) throw new CliError(missingError);
  return machineKey;
}

function commonDaemonLaunchOptions(localOpts: Record<string, unknown>) {
  const startupReceiptPath = localOpts.startupReceipt as string | undefined;
  const installSource = parseInstallSourceOption(localOpts.installSource as string | undefined);
  return {
    serverUrl: localOpts.serverUrl as string | undefined,
    wsUrl: localOpts.wsUrl as string | undefined,
    baseDir: localOpts.baseDir as string | undefined,
    ...(startupReceiptPath ? { startupReceiptPath } : {}),
    ...(installSource ? { installSource } : {}),
  };
}

export function registerDaemonCommands(program: Command, stdin?: CliInputStream): void {
  const daemon = silentCommand(
    program,
    "daemon",
    "manage the local Alook machine connector daemon (start|reconnect|stop|list|status|probe)",
  );

  silentCommand(daemon, "start", "start the daemon (connects to server, manages agent lifecycles)")
    .option("--machine-key <key>", "machine key for first-time pairing (or ALOOK_MACHINE_KEY env)")
    .option("--credential-stdin", "read JSON machine-key credential payload from stdin")
    .option("--id <machineId>", "restart a previously paired machine by id")
    .option("--server-url <url>", "server HTTP URL (or ALOOK_SERVER_URL; defaults to production)")
    .option("--ws-url <url>", "server WebSocket URL (or ALOOK_SERVER_WS_URL; defaults to production)")
    .option("--base-dir <path>", "data directory for agent workspaces and pidfile (or ALOOK_DATA_DIR env)")
    .option("--startup-receipt <path>", "write versioned private startup milestone receipt JSON to path")
    .option("--install-source <source>", "daemon install source (npm or managed-slot)")
    .option("--owner-pubkey <b64url>", "pin Ed25519 owner root public key locally on first start")
    .option("--owner-handle <handle>", "pin owner Alook handle (e.g. name#1234) locally on first start")
    .option("--auto-update", "enable opt-in headless Linux managed-slot idle auto-updates")
    .option("--no-auto-update", "disable opt-in managed-slot auto-updates")
    .option("--foreground", "run in the current process and tee daemon logs to the terminal")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const explicitMachineKey = localOpts.machineKey as string | undefined;
      const credentialStdin = localOpts.credentialStdin === true;
      const id = localOpts.id as string | undefined;
      const envMachineKey = consumeEnvVarCaseInsensitive("ALOOK_MACHINE_KEY");
      const launchOpts = commonDaemonLaunchOptions(localOpts);
      const startModeError =
        "daemon start requires exactly one of --machine-key <key>, --id <machineId>, or --credential-stdin";
      if ([Boolean(explicitMachineKey), Boolean(id), credentialStdin].filter(Boolean).length > 1) {
        throw new CliError(startModeError);
      }
      const { daemonStart, daemonStartById } = await import("./daemon-start.js");
      const ownerPubKey = localOpts.ownerPubKey as string | undefined;
      const ownerHandle = localOpts.ownerHandle as string | undefined;
      const autoUpdate = typeof localOpts.autoUpdate === "boolean" ? localOpts.autoUpdate : undefined;
      if (id) {
        await daemonStartById({
          id,
          baseDir: launchOpts.baseDir,
          foreground: localOpts.foreground === true,
          ...(launchOpts.startupReceiptPath ? { startupReceiptPath: launchOpts.startupReceiptPath } : {}),
          ...(launchOpts.installSource ? { installSource: launchOpts.installSource } : {}),
          ...(ownerPubKey ? { ownerPubKey } : {}),
          ...(ownerHandle ? { ownerHandle } : {}),
          ...(autoUpdate !== undefined ? { autoUpdate } : {}),
        });
        return;
      }
      const machineKey = await resolveMachineKeyOption(localOpts, envMachineKey, stdin, startModeError);
      await daemonStart({
        machineKey,
        ...launchOpts,
        ...(ownerPubKey ? { ownerPubKey } : {}),
        ...(ownerHandle ? { ownerHandle } : {}),
        ...(autoUpdate !== undefined ? { autoUpdate } : {}),
        foreground: localOpts.foreground === true,
      });
    });

  silentCommand(daemon, "run", undefined, { hidden: true }).action(async () => {
    const { daemonRunFromIpc } = await import("./daemon-start.js");
    await daemonRunFromIpc();
  });

  silentCommand(daemon, "reconnect", "rotate and reconnect one previously paired machine")
    .requiredOption("--id <machineId>", "machine id shown by daemon list")
    .option("--machine-key <key>", "cmt_ reconnect token (or ALOOK_MACHINE_KEY env)")
    .option("--credential-stdin", "read JSON reconnect credential payload from stdin")
    .option("--server-url <url>", "server HTTP URL (defaults to the saved launch record)")
    .option("--ws-url <url>", "server WebSocket URL (defaults to the saved launch record)")
    .option("--base-dir <path>", "data directory for agent workspaces and pidfile")
    .option("--startup-receipt <path>", "write versioned private startup milestone receipt JSON to path")
    .option("--install-source <source>", "daemon install source (npm or managed-slot)")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const envMachineKey = consumeEnvVarCaseInsensitive("ALOOK_MACHINE_KEY");
      const launchOpts = commonDaemonLaunchOptions(localOpts);
      if (localOpts.machineKey && localOpts.credentialStdin === true) {
        throw new CliError("daemon reconnect cannot combine --machine-key with --credential-stdin");
      }
      const machineKey = await resolveMachineKeyOption(
        localOpts,
        envMachineKey,
        stdin,
        "daemon reconnect requires --machine-key <key>, --credential-stdin, or ALOOK_MACHINE_KEY env",
      );
      const { daemonReconnect } = await import("./daemon-start.js");
      await daemonReconnect({
        id: localOpts.id as string,
        machineKey,
        ...launchOpts,
      });
    });

  silentCommand(daemon, "resume", undefined, { hidden: true })
    .requiredOption("--id <machineId>")
    .requiredOption("--base-dir <path>")
    .requiredOption("--request-id <id>")
    .option("--startup-receipt <path>", "write versioned private startup milestone receipt JSON to path")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const startupReceiptPath = localOpts.startupReceipt as string | undefined;
      const { daemonResume } = await import("./daemon-start.js");
      await daemonResume({
        id: localOpts.id as string,
        baseDir: localOpts.baseDir as string,
        requestId: localOpts.requestId as string,
        ...(startupReceiptPath ? { startupReceiptPath } : {}),
      });
    });

  silentCommand(daemon, "refresh-run", undefined, { hidden: true }).action(async () => {
    const { daemonRefreshFromIpc } = await import("./daemon-refresh.js");
    await daemonRefreshFromIpc();
  });

  silentCommand(daemon, "replace", undefined, { hidden: true })
    .requiredOption("--id <machineId>")
    .requiredOption("--base-dir <path>")
    .requiredOption("--request-id <id>")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonReplace } = await import("./daemon-update.js");
      await daemonReplace({
        id: localOpts.id as string,
        baseDir: localOpts.baseDir as string,
        requestId: localOpts.requestId as string,
      });
    });

  silentCommand(daemon, "stop", "stop a daemon by its id (from `alook daemon list`)")
    .argument("<id>", "daemon id from `alook daemon list` (the ID column)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command, id: string) {
      const { daemonStop } = await import("./daemon-start.js");
      await daemonStop({ id, baseDir: this.opts().baseDir as string | undefined });
    });

  silentCommand(daemon, "saved-machines", undefined, { hidden: true })
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command) {
      const { savedDaemonMachineIds } = await import("./daemon-state.js");
      printEnvelope({ success: { machineIds: savedDaemonMachineIds({ baseDir: this.opts().baseDir as string | undefined }) } });
    });

  silentCommand(daemon, "list", "list running daemons on this machine")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .option("--json", "print a machine-readable JSON envelope")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonList } = await import("./daemon-start.js");
      const daemons = daemonList({ baseDir: localOpts.baseDir as string | undefined });
      if (localOpts.json === true) {
        printEnvelope({ success: { daemons } });
        return;
      }
      // `daemon list` is for a HUMAN operator — print a table, not JSON (the
      // agent-facing commands keep their JSON envelope). The ID column is what
      // you pass to `daemon stop <id>`.
      process.stdout.write(renderDaemonList(daemons) + "\n");
    });

  silentCommand(daemon, "status", "dump each agent's current FSM state from a daemon's status snapshot")
    .argument("[id]", "daemon id from `alook daemon list` (omit if only one daemon)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command, id: string | undefined) {
      const baseDir = this.opts().baseDir as string | undefined;
      const { daemonStatus } = await import("./daemon-start.js");
      const status = daemonStatus({ id, baseDir });

      if (status.ambiguous) {
        printEnvelope({
          error: "multiple daemons on this machine — pass an id: `alook daemon status <id>`",
          hint: `available ids: ${(status.availableIds ?? []).join(", ")} (see \`alook daemon list\`)`,
        });
        return;
      }
      const { getDaemonOwnerSecuritySummary } = await import("../auth/owner-trust-cli.js");
      const ownerSecurity = getDaemonOwnerSecuritySummary({ id, baseDir });
      printEnvelope({
        success: {
          status,
          ...(ownerSecurity?.pinned ? { ownerSecurity } : {}),
        },
      });
    });

  const runOwnerCliAction = async (fn: () => Promise<unknown> | unknown): Promise<void> => {
    try {
      printEnvelope({ success: await fn() });
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err));
    }
  };

  const LEADING_HYPHEN_ED25519_PUBKEY_RE = /^-[A-Za-z0-9_-]{42}$/;
  const TRUST_OWNER_VALUE_OPTS = new Set([
    "--id",
    "--owner-user-id",
    "--owner-handle",
    "--bot-cert",
    "--seed-bot-id",
    "--base-dir",
  ]);

  const trustOwnerCmd = silentCommand(
    daemon,
    "trust-owner",
    "pin or rebind this machine's trusted Ed25519 owner root public key",
  )
    .argument("<pubKey>", "43-char base64url Ed25519 owner root public key")
    .option("--id <machineId>", "daemon machine id (omit if only one saved machine exists)")
    .option("--owner-user-id <userId>", "owner user id (defaults to saved machine credential)")
    .option("--owner-handle <handle>", "pin owner Alook handle (e.g. name#1234)")
    .option("--bot-cert <jsonOrFile>", "install a root-signed bot:message machine certificate JSON or file path")
    .option(
      "--seed-bot-id <botId>",
      "authorized bot id to seed on initial pin (repeatable)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command, pubKey: string) {
      const localOpts = this.opts();
      await runOwnerCliAction(async () => {
        const [{ daemonTrustOwner }, { toMachineBotWireFields }] = await Promise.all([
          import("../auth/owner-trust-cli.js"),
          import("../auth/owner-trust-store.js"),
        ]);
        const seedBotIds = Array.isArray(localOpts.seedBotId) ? (localOpts.seedBotId as string[]) : [];
        const { machineId, trust, machineAuth, seededBotIds, seededImTriggerCount } = await daemonTrustOwner({
          pubKey,
          id: localOpts.id as string | undefined,
          ownerUserId: localOpts.ownerUserId as string | undefined,
          ownerHandle: localOpts.ownerHandle as string | undefined,
          botCertArg: localOpts.botCert as string | undefined,
          ...(seedBotIds.length > 0 ? { seedBotIds } : {}),
          baseDir: localOpts.baseDir as string | undefined,
        });
        return {
          machineId,
          ownerUserId: trust.ownerUserId,
          rootKeyId: trust.rootKeyId,
          pinnedAt: trust.pinnedAt,
          ...(seededBotIds.length > 0 ? { seededBotIds } : {}),
          seededImTriggerCount,
          ...toMachineBotWireFields(machineAuth),
        };
      });
    });

  // Base64url Ed25519 public keys start with '-' in 1/64 of keys; extract an exact 43-char
  // leading-hyphen pubKey token into operands while keeping Commander option validation strict.
  const baseTrustOwnerParseOptions = trustOwnerCmd.parseOptions.bind(trustOwnerCmd);
  trustOwnerCmd.parseOptions = (operands: string[]) => {
    const normalized: string[] = [];
    let extractedPubKey: string | undefined;
    let expectValue = false;
    let afterDoubleDash = false;
    for (const token of operands) {
      if (afterDoubleDash || expectValue) {
        expectValue = false;
        normalized.push(token);
      } else if (token === "--") {
        afterDoubleDash = true;
        normalized.push(token);
      } else if (TRUST_OWNER_VALUE_OPTS.has(token)) {
        expectValue = true;
        normalized.push(token);
      } else if (extractedPubKey === undefined && LEADING_HYPHEN_ED25519_PUBKEY_RE.test(token)) {
        extractedPubKey = token;
      } else {
        normalized.push(token);
      }
    }
    const parsed = baseTrustOwnerParseOptions(normalized);
    if (extractedPubKey !== undefined) {
      parsed.operands = [extractedPubKey, ...parsed.operands];
    }
    return parsed;
  };

  silentCommand(daemon, "pair-bots", "pair this machine's bot signing key via desktop approval")
    .option("--code <digits>", "6-digit approval code shown on your main computer (uses running daemon)")
    .option("--ws-url <url>", "user WebSocket URL for standalone pairing (e.g. wss://alook.ai/api/ws)")
    .option("--token <token>", "owner WebSocket auth token (or ALOOK_WS_TOKEN env)")
    .option("--label <label>", "device label shown on desktop approval prompt")
    .option("--id <machineId>", "daemon machine id (omit if only one saved machine exists)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const code = localOpts.code as string | undefined;
      const wsUrl = localOpts.wsUrl as string | undefined;
      if (!code && !wsUrl) {
        throw new CliError("pair-bots requires either --code <6-digit> or --ws-url <url>");
      }
      await runOwnerCliAction(async () => {
        const { daemonPairBots, daemonPairBotsViaLocalBridge } = await import("../auth/owner-trust-cli.js");
        if (code) {
          return daemonPairBotsViaLocalBridge({
            code,
            id: localOpts.id as string | undefined,
            baseDir: localOpts.baseDir as string | undefined,
          });
        }
        const authToken = (localOpts.token as string | undefined)
          ?? consumeEnvVarCaseInsensitive("ALOOK_WS_TOKEN");
        return daemonPairBots({
          wsUrl: wsUrl!,
          ...(authToken ? { authToken } : {}),
          label: localOpts.label as string | undefined,
          id: localOpts.id as string | undefined,
          baseDir: localOpts.baseDir as string | undefined,
        });
      });
    });

  silentCommand(daemon, "revoke-owner-device", "apply a root-signed owner device revocation list locally")
    .option("--file <path>", "path to signed OwnerRevocationList JSON file")
    .option("--json <json>", "inline signed OwnerRevocationList JSON")
    .option("--id <machineId>", "daemon machine id (omit if only one saved machine exists)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      await runOwnerCliAction(async () => {
        const { daemonRevokeOwnerDevice } = await import("../auth/owner-trust-cli.js");
        const { machineId, trust } = daemonRevokeOwnerDevice({
          filePath: localOpts.file as string | undefined,
          rawJson: localOpts.json as string | undefined,
          id: localOpts.id as string | undefined,
          baseDir: localOpts.baseDir as string | undefined,
        });
        return { machineId, revocationRev: trust.revocationRev, revokedKeyIds: trust.revokedKeyIds };
      });
    });

  silentCommand(daemon, "probe", "probe local AI agent backends the same way the daemon does")
    .option("--backend <id>", "probe a single backend id instead of all builtin backends")
    .option("--current-env", "probe using the current process environment instead of loading the login shell environment")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonProbe, UnknownBackendError } = await import("./daemon-probe.js");
      try {
        const report = await daemonProbe({
          backend: localOpts.backend as string | undefined,
          currentEnv: localOpts.currentEnv === true,
        });
        printEnvelope({ success: report });
      } catch (err) {
        if (err instanceof UnknownBackendError) {
          throw new CliError(
            err.message,
            `available backends: ${err.available.join(", ")}`,
          );
        }
        throw err;
      }
    });
}
