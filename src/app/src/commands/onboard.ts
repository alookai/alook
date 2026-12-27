import { addServicePortOptions, servicePortsFromOptions } from "../lib/service-topology.js";
import { Command } from "commander";
import { execFileSync, execSync, spawn as spawnAsync } from "child_process";
import { createInterface } from "readline";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { checkNodeVersion, checkPorts } from "../lib/checks.js";
import { prepareSelfHosted } from "../lib/prepare-self-hosted.js";
import { startServices, isRunning } from "../lib/services.js";
import {
  collectEmail,
  registerUser,
  createPairingToken,
  waitForServer,
} from "../lib/register.js";
import { DEFAULT_PORTS, WEB_URL } from "../lib/constants.js";
import { pairAndStartDaemon } from "../lib/daemon.js";

export function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
  runFile: typeof execFileSync = execFileSync,
): boolean {
  const candidates: ReadonlyArray<[string, readonly string[]]> =
    platform === "darwin"
      ? [["pbcopy", []]]
      : platform === "win32"
        ? [["clip", []]]
        : [
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ];
  for (const [cmd, args] of candidates) {
    try {
      runFile(cmd, args, { input: text, stdio: ["pipe", "ignore", "ignore"], env: sanitizeChildEnv(process.env) });
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function onboardCommand(): Command {
  return addServicePortOptions(new Command("onboard").description("Set up and start Alook locally"), DEFAULT_PORTS)
    .option("--skip-register", "Skip account creation (just start services)")
    .action(async (opts) => {
      const ports = servicePortsFromOptions(opts);

      console.log("\n🚀 Alook Local Setup\n");

      checkNodeVersion();

      await checkPorts(ports);

      let email: string | undefined;
      if (!opts.skipRegister) {
        email = await collectEmail();
      }

      const devMode = !!process.env.ALOOK_PROJECT_ROOT;

      if (devMode) {

        const root = process.env.ALOOK_PROJECT_ROOT!;
        console.log("Preparing dev environment...");
        try {
          execSync("pnpm predev", { cwd: root, stdio: "inherit", env: sanitizeChildEnv(process.env) });
        } catch {}
        execSync("pnpm db:migrate", { cwd: root, stdio: ["pipe", "inherit", "inherit"], env: sanitizeChildEnv(process.env) });
      } else {

        prepareSelfHosted(ports);
      }

      if (isRunning()) {
        console.log("\nServices already running.");
      } else {
        await startServices(ports, { foreground: devMode });
      }

      const baseURL = WEB_URL(ports.web);
      console.log("\nWaiting for server to be ready...");
      await waitForServer(baseURL);
      console.log("  ✓ Server ready\n");

      let ownerCredentials: { password: string; passwordPath: string } | undefined;
      if (email) {
        const { sessionCookie, password, passwordPath } = await registerUser(baseURL, email);
        ownerCredentials = { password, passwordPath };
        const { tokenId } = await createPairingToken(baseURL, sessionCookie);
        console.log("Starting daemon...");
        if (!pairAndStartDaemon(tokenId, ports)) {
          console.warn("  Warning: daemon auto-start failed.");
          console.warn(`  Open ${baseURL}/c/me/machines to generate a new pairing command.`);
        }
      }

      console.log("\n" + "─".repeat(50));
      console.log("\n⚠️  Local mode: email send/receive is not available.");
      console.log("   To enable email, connect to alook.ai cloud.\n");
      console.log("─".repeat(50));
      console.log(`\n🎉 Alook is running!`);
      console.log(`   Dashboard: ${baseURL}`);
      if (email) {
        console.log(`   Login:     ${email}`);
        if (ownerCredentials) {
          console.log(`   Password:  ${ownerCredentials.password}`);
          console.log(`   Saved in:  ${ownerCredentials.passwordPath}`);
        }
      }
      console.log(`\n   Stop:   npx @alook/app stop`);
      console.log(`   Start:  npx @alook/app start`);
      console.log(`   Update: npx @alook/app@latest update\n`);

      const signInURL = `${baseURL}/sign-in`;
      if (email && copyToClipboard(email)) {
        console.log(`   Email copied to clipboard.\n`);
      }

      const headlessLinux =
        process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
      if (headlessLinux || !process.stdin.isTTY) {
        return;
      }

      const rl = createInterface({ input: process.stdin, output: process.stdout });
      await new Promise<void>((resolve) => {
        rl.question("Press Enter to open the dashboard...", () => {
          rl.close();
          resolve();
        });
      });

      const openCmd = process.platform === "darwin" ? "open" :
        process.platform === "win32" ? "cmd" : "xdg-open";
      try {
        const openArgs = process.platform === "win32"
          ? ["/c", "start", "", signInURL]
          : [signInURL];
        const child = spawnAsync(openCmd, openArgs, {
          stdio: "ignore",
          detached: true,
          env: sanitizeChildEnv(process.env),
        });
        if (typeof child.on === "function") child.on("error", () => {});
        child.unref();
      } catch {}
    });
}
