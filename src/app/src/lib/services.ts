import { SELF_HOSTED_SERVICES, type ServiceKey } from "./service-topology.js";
import type { DevPortProfile } from "@alook/shared";
import { spawn, execFileSync, type ChildProcess } from "child_process";
import { createConnection } from "net";
import { dirname, join } from "path";
import { openSync, closeSync } from "fs";
import { resolveMode, sanitizeChildEnv } from "@alook/shared";
import { SELF_HOSTED_DIR } from "./constants.js";
import { ensurePrivateDir } from "./secrets.js";
import { writePids, readPids, isAlive, isValidServicePid, clearPids } from "./pid.js";
import { wranglerProcess } from "./wrangler.js";

interface StartOptions {
  foreground?: boolean;
  waitForPort?: (port: number, child: ChildProcess) => Promise<void>;
}

const START_SERVICE_ORDER: readonly ServiceKey[] = [
  "emailWorker",
  "api",
  "wsDo",
  "queueWorker",
  "web",
];
const STAGGER_WAIT_SERVICES = new Set<ServiceKey>(["api", "wsDo", "queueWorker"]);
const WORKER_PORT_WAIT_TIMEOUT_MS = 15_000;
const WORKER_PORT_POLL_INTERVAL_MS = 100;
const TCP_PROBE_TIMEOUT_MS = 300;

const isDevMode =
  resolveMode({ nodeEnv: process.env.NODE_ENV }) === "dev" &&
  !!process.env.ALOOK_PROJECT_ROOT;

function logDir(): string {
  const dir = join(SELF_HOSTED_DIR, "logs");
  ensurePrivateDir(dir);
  return dir;
}

function registryDir(): string {
  const dir = join(SELF_HOSTED_DIR, ".wrangler-registry");
  ensurePrivateDir(dir);
  return dir;
}

function spawnService(name: string, cmd: string, args: string[], cwd: string, foreground: boolean): ChildProcess {
  const childEnv = sanitizeChildEnv(process.env, {
    NODE_ENV: "development",
    WRANGLER_REGISTRY_PATH: registryDir(),
  });
  if (foreground) {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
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
    env: childEnv,
  });
  child.unref();
  closeSync(logFd);
  return child;
}

function killProcess(pid: number): boolean {
  if (!isValidServicePid(pid)) return false;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        env: sanitizeChildEnv(process.env),
      });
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

function probeTcpPort(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(TCP_PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function waitForLocalPort(
  port: number,
  child: ChildProcess,
  timeoutMs = WORKER_PORT_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null || child.killed || !isAlive(child.pid)) {
      return;
    }
    if (await probeTcpPort("127.0.0.1", port)) return;
    if (await probeTcpPort("::1", port)) return;
    await new Promise((resolve) => setTimeout(resolve, WORKER_PORT_POLL_INTERVAL_MS));
  }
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
  const waitForPort = opts.waitForPort ?? waitForLocalPort;
  console.log(`Starting services${foreground ? " (foreground)" : ""}...`);

  ensurePrivateDir(SELF_HOSTED_DIR);
  const sharedStateDir = join(SELF_HOSTED_DIR, "web", ".wrangler", "state");
  const emailStateDir = join(SELF_HOSTED_DIR, "email-worker", ".wrangler", "state");
  ensurePrivateDir(dirname(sharedStateDir));
  ensurePrivateDir(sharedStateDir);
  ensurePrivateDir(dirname(emailStateDir));
  ensurePrivateDir(emailStateDir);

  const orderedServices = START_SERVICE_ORDER.map((key) =>
    SELF_HOSTED_SERVICES.find((service) => service.key === key)!,
  );
  const processes = orderedServices.map((service) => {
    const extraApiFlags = service.key === "api" ? ["--infer-origin-from-routes=false"] : [];
    const persistTo = ["--persist-to", service.key === "emailWorker" ? emailStateDir : sharedStateDir];
    if (isDevMode) {
      const args = service.key === "web"
        ? ["next", "dev", "--port", String(ports.web)]
        : ["wrangler", "dev", "--local", "--port", String(ports[service.key]), ...extraApiFlags, ...persistTo];
      return { service, command: "npx", args, cwd: join(process.env.ALOOK_PROJECT_ROOT!, "src", service.directory) };
    }
    return {
      service,
      ...wranglerProcess(["dev", "--local", "--port", String(ports[service.key]), ...extraApiFlags, ...persistTo]),
      cwd: join(SELF_HOSTED_DIR, service.directory),
    };
  });

  const started: Array<(typeof processes)[number] & { child: ChildProcess }> = [];
  for (const record of processes) {
    const child = spawnService(record.service.directory, record.command, record.args, record.cwd, foreground);
    started.push({ ...record, child });
    if (child.pid && STAGGER_WAIT_SERVICES.has(record.service.key)) {
      await waitForPort(ports[record.service.key], child);
    }
  }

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
