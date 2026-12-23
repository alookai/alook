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
    .option("--foreground", "run in the current process and tee daemon logs to the terminal")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const explicitMachineKey = localOpts.machineKey as string | undefined;
      const credentialStdin = localOpts.credentialStdin === true;
      const id = localOpts.id as string | undefined;
      const envMachineKey = consumeEnvVarCaseInsensitive("ALOOK_MACHINE_KEY");
      const startupReceiptPath = localOpts.startupReceipt as string | undefined;
      const rawInstallSource = localOpts.installSource as string | undefined;
      const installSource = rawInstallSource !== undefined
        ? parseDaemonInstallSource(rawInstallSource)
        : undefined;
      if (rawInstallSource !== undefined && !installSource) {
        throw new CliError("invalid --install-source value; expected 'npm' or 'managed-slot'");
      }
      const explicitModes = [Boolean(explicitMachineKey), Boolean(id), credentialStdin].filter(Boolean).length;
      if (explicitModes > 1) {
        throw new CliError("daemon start requires exactly one of --machine-key <key>, --id <machineId>, or --credential-stdin");
      }
      const { daemonStart, daemonStartById } = await import("./daemon-start.js");
      if (id) {
        await daemonStartById({
          id,
          baseDir: localOpts.baseDir as string | undefined,
          foreground: localOpts.foreground === true,
          ...(startupReceiptPath ? { startupReceiptPath } : {}),
          ...(installSource ? { installSource } : {}),
        });
        return;
      }
      if (credentialStdin) {
        const { readCredentialFromStdin } = await import("./daemon-bootstrap-exchange.js");
        const stdinPayload = await readCredentialFromStdin(stdin as NodeJS.ReadableStream | undefined);
        await daemonStart({
          machineKey: stdinPayload.machineKey,
          serverUrl: localOpts.serverUrl as string | undefined,
          wsUrl: localOpts.wsUrl as string | undefined,
          baseDir: localOpts.baseDir as string | undefined,
          foreground: localOpts.foreground === true,
          ...(startupReceiptPath ? { startupReceiptPath } : {}),
          ...(installSource ? { installSource } : {}),
        });
        return;
      }
      const machineKey = explicitMachineKey ?? envMachineKey;
      if (!machineKey) {
        throw new CliError("daemon start requires exactly one of --machine-key <key>, --id <machineId>, or --credential-stdin");
      }
      await daemonStart({
        machineKey,
        serverUrl: localOpts.serverUrl as string | undefined,
        wsUrl: localOpts.wsUrl as string | undefined,
        baseDir: localOpts.baseDir as string | undefined,
        foreground: localOpts.foreground === true,
        ...(startupReceiptPath ? { startupReceiptPath } : {}),
        ...(installSource ? { installSource } : {}),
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
      const explicitMachineKey = localOpts.machineKey as string | undefined;
      const credentialStdin = localOpts.credentialStdin === true;
      const envMachineKey = consumeEnvVarCaseInsensitive("ALOOK_MACHINE_KEY");
      const startupReceiptPath = localOpts.startupReceipt as string | undefined;
      const rawInstallSource = localOpts.installSource as string | undefined;
      const installSource = rawInstallSource !== undefined
        ? parseDaemonInstallSource(rawInstallSource)
        : undefined;
      if (rawInstallSource !== undefined && !installSource) {
        throw new CliError("invalid --install-source value; expected 'npm' or 'managed-slot'");
      }
      if (explicitMachineKey && credentialStdin) {
        throw new CliError("daemon reconnect cannot combine --machine-key with --credential-stdin");
      }
      let machineKey: string | undefined;
      if (credentialStdin) {
        const { readCredentialFromStdin } = await import("./daemon-bootstrap-exchange.js");
        const stdinPayload = await readCredentialFromStdin(stdin as NodeJS.ReadableStream | undefined);
        machineKey = stdinPayload.machineKey;
      } else {
        machineKey = explicitMachineKey ?? envMachineKey;
      }
      if (!machineKey) {
        throw new CliError("daemon reconnect requires --machine-key <key>, --credential-stdin, or ALOOK_MACHINE_KEY env");
      }
      const { daemonReconnect } = await import("./daemon-start.js");
      await daemonReconnect({
        id: localOpts.id as string,
        machineKey,
        serverUrl: localOpts.serverUrl as string | undefined,
        wsUrl: localOpts.wsUrl as string | undefined,
        baseDir: localOpts.baseDir as string | undefined,
        ...(startupReceiptPath ? { startupReceiptPath } : {}),
        ...(installSource ? { installSource } : {}),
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
      const { daemonStatus } = await import("./daemon-start.js");
      const status = daemonStatus({ id, baseDir: this.opts().baseDir as string | undefined });

      if (status.ambiguous) {
        printEnvelope({
          error: "multiple daemons on this machine — pass an id: `alook daemon status <id>`",
          hint: `available ids: ${(status.availableIds ?? []).join(", ")} (see \`alook daemon list\`)`,
        });
        return;
      }
      printEnvelope({ success: { status } });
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
