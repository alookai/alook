import { SELF_HOSTED_SERVICES } from "./service-topology.js";
import type { DevPortProfile } from "@alook/shared";
import { spawn, execSync, type ChildProcess } from "child_process";
import { join } from "path";
import { openSync, closeSync } from "fs";
import { resolveMode } from "@alook/shared";
import { SELF_HOSTED_DIR } from "./constants.js";
import { ensurePrivateDir } from "./secrets.js";
import { writePids, readPids, isAlive, clearPids } from "./pid.js";
import { wranglerProcess } from "./wrangler.js";

interface StartOptions {
  foreground?: boolean;
}

const isDevMode =
  resolveMode({ nodeEnv: process.env.NODE_ENV }) === "dev" &&
  !!process.env.ALOOK_PROJECT_ROOT;

function logDir(): string {
  const dir = join(SELF_HOSTED_DIR, "logs");
  ensurePrivateDir(dir);
  return dir;
}

function spawnService(name: string, cmd: string, args: string[], cwd: string, foreground: boolean): ChildProcess {
  if (foreground) {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_ENV: "development" },
    });
    child.stdout?.on("data", (data: Buffer) => {
      const lines = data.toString().trimEnd();
      if (lines) console.log(`[${name}] ${lines}`);
    });
    child.stderr?.on("data", (data: Buffer) => {
      const lines = data.toString().trimEnd();
      if (lines) console.log(`[${name}] ${lines}`);
    });
    return child;
  }
  const logPath = join(logDir(), `${name}.log`);
  const logFd = openSync(logPath, "a", 0o600);
  const child = spawn(cmd, args, {
    cwd,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, NODE_ENV: "development" },
  });
  child.unref();
  closeSync(logFd);
  return child;
}

function killProcess(pid: number): boolean {
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore" });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        process.kill(pid, "SIGTERM");
      }
    }
    return true;
  } catch {
    return false;
  }
}

function collectSpawnError(child: ChildProcess): Promise<Error | undefined> {
  if (typeof child.once !== "function") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearImmediate(timer);
      if (typeof child.off === "function") {
        child.off("error", onError);
        child.off("spawn", onSpawn);
      } else if (typeof child.removeListener === "function") {
        child.removeListener("error", onError);
        child.removeListener("spawn", onSpawn);
      }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(error);
    };
    const onError = (error: Error) => finish(error);
    const onSpawn = () => finish(undefined);
    const timer = setImmediate(() => finish(undefined));
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

export async function startServices(ports: DevPortProfile, opts: StartOptions = {}): Promise<void> {
  const existing = readPids();
  const anyAlive = SELF_HOSTED_SERVICES.map((service) => existing[service.key]).some(
    (pid) => pid && isAlive(pid),
  );
  if (anyAlive) {
    console.log("Services already running. Use 'alook-app stop' first.");
    return;
  }

  const foreground = opts.foreground ?? false;
  console.log(`Starting services${foreground ? " (foreground)" : ""}...`);

  ensurePrivateDir(SELF_HOSTED_DIR);
  const persistStateDir = join(SELF_HOSTED_DIR, "web", ".wrangler", "state");
  ensurePrivateDir(persistStateDir);
  const persistTo = ["--persist-to", persistStateDir];
  const enableDebugInspector = process.env.ALOOK_SELF_HOSTED_DEBUG === "1";
  const processes = SELF_HOSTED_SERVICES.map((service) => {
    const extraApiFlags = service.key === "api" ? ["--infer-origin-from-routes=false"] : [];
    const inspectorFlags = enableDebugInspector
      ? ["--inspector-port", String(service.inspectorPort)]
      : [];
    if (isDevMode) {
      const args = service.key === "web"
        ? ["next", "dev", "--port", String(ports.web)]
        : ["wrangler", "dev", "--local", "--port", String(ports[service.key]), ...inspectorFlags, ...extraApiFlags, ...persistTo];
      return { service, command: "npx", args, cwd: join(process.env.ALOOK_PROJECT_ROOT!, "src", service.directory) };
    }
    return {
      service,
      ...wranglerProcess(["dev", "--local", "--port", String(ports[service.key]), ...inspectorFlags, ...extraApiFlags, ...persistTo]),
      cwd: join(SELF_HOSTED_DIR, service.directory),
    };
  });
  const started = processes.map((record) => ({ ...record,
    child: spawnService(record.service.directory, record.command, record.args, record.cwd, foreground),
  }));

  const failed = started.filter(({ child }) => !child.pid);
  if (failed.length > 0) {
    const failures = await Promise.all(
      failed.map(async (record) => ({
        record,
        error: await collectSpawnError(record.child),
      })),
    );
    console.error("Error: failed to start one or more services.");
    for (const { record, error } of failures) {
      const cmd = [record.command, ...record.args].join(" ");
      const reason = error?.message || "process did not start";
      console.error(`  ${record.service.label} (${cmd}, cwd=${record.cwd}): ${reason}`);
    }
    for (const { child } of started) {
      if (child.pid) killProcess(child.pid);
    }
    process.exit(1);
  }

  const pids = Object.fromEntries(started.map(({ service, child }) => [service.key, child.pid!]));
  writePids({
    ...pids,
    ports: Object.fromEntries(SELF_HOSTED_SERVICES.map((service) => [service.key, ports[service.key]])),
  });

  for (const service of SELF_HOSTED_SERVICES) {
    const address = service.key === "web" ? `http://localhost:${ports.web}` : `port ${ports[service.key]}`;
    console.log(`  ${`${service.label}:`.padEnd(14)}${address} (pid=${pids[service.key]})`);
  }

  if (foreground) {
    let exiting = false;
    const cleanup = () => {
      if (exiting) return;
      exiting = true;
      console.log("\nStopping services...");
      for (const { child } of started) {
        if (child.pid) killProcess(child.pid);
      }
      clearPids();
      process.exit(0);
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
  }
}

export function stopServices(): void {
  const pids = readPids();
  let stopped = 0;

  for (const service of SELF_HOSTED_SERVICES) {
    const name = service.key;
    const pid = pids[name];
    if (pid && isAlive(pid)) {
      if (killProcess(pid)) {
        stopped++;
        console.log(`  Stopped ${name} (pid=${pid})`);
      } else {
        console.warn(`  Could not stop ${name} (pid=${pid})`);
      }
    }
  }

  if (stopped === 0) {
    console.log("No running services found.");
  }

  clearPids();
}

export function isRunning(): boolean {
  const pids = readPids();
  return SELF_HOSTED_SERVICES.map((service) => pids[service.key]).some(
    (pid) => pid && isAlive(pid),
  );
}
