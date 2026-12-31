import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { applyManagedComputerHelperEnv } from "./computer-driver-factory.js";
import { ALOOK_INSTALL_SOURCE_ENV, resolveDaemonInstallSource, type DaemonInstallSource } from "./daemon-install-source.js";
import { readShellEnvironment } from "./shell-environment.js";
import { daemonProcessArguments, ownsDaemon } from "./daemon-state.js";
import type { DaemonOwnerContext } from "./daemon-ownership.js";

type RefreshContext = DaemonOwnerContext & {
  installSource?: DaemonInstallSource;
  nativeRebindSecret?: string;
};

function setEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper) delete env[existing];
  }
  env[key] = value;
}

export function createDaemonRefreshHandler(context: RefreshContext, options: {
  readEnvironment?: typeof readShellEnvironment;
  spawnProcess?: typeof spawn;
  currentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): () => Promise<void> {
  const { installSource: explicitInstallSource, nativeRebindSecret, ...ownerContext } = context;
  let active = false;
  return async () => {
    if (active) return;
    if (!ownsDaemon(ownerContext)) throw new Error("ownership_changed");
    active = true;
    try {
      const currentEnv = options.currentEnv ?? process.env;
      const environment = sanitizeChildEnv(await (options.readEnvironment ?? readShellEnvironment)());
      if (!ownsDaemon(ownerContext)) throw new Error("ownership_changed");
      const priorEnvironment = sanitizeChildEnv(currentEnv);
      const installSource = resolveDaemonInstallSource({ explicit: explicitInstallSource, env: currentEnv });
      if (installSource === "managed-slot") {
        setEnvCaseInsensitive(environment, ALOOK_INSTALL_SOURCE_ENV, "managed-slot");
        setEnvCaseInsensitive(priorEnvironment, ALOOK_INSTALL_SOURCE_ENV, "managed-slot");
        applyManagedComputerHelperEnv(environment, currentEnv, { platform: options.platform });
        applyManagedComputerHelperEnv(priorEnvironment, currentEnv, { platform: options.platform });
      }
      if (currentEnv.ALOOK_DAEMON_PACKAGE_WRAPPER) environment.ALOOK_DAEMON_PACKAGE_WRAPPER = currentEnv.ALOOK_DAEMON_PACKAGE_WRAPPER;
      if (currentEnv.NODE_ENV === "test") {
        for (const [key, value] of Object.entries(currentEnv)) {
          if (key === "NODE_ENV" || key.startsWith("ALOOK_DAEMON_TEST_")) environment[key] = value;
        }
      }
      const helper = (options.spawnProcess ?? spawn)(process.execPath, daemonProcessArguments("refresh-run"), {
        env: environment, cwd: process.cwd(), detached: true, windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      await new Promise<void>((resolve, reject) => {
        helper.once("error", reject);
        helper.once("exit", (code) => code === 0 ? resolve() : reject(new Error("restart_failed")));
        helper.send!(
          {
            context: ownerContext,
            requestId: randomUUID(),
            priorEnvironment,
            ...(nativeRebindSecret ? { nativeRebindSecret } : {}),
          },
          (error) => { if (error) reject(error); },
        );
        helper.unref();
        helper.channel?.unref();
      });
    } finally { active = false; }
  };
}
