import { Command } from "commander";
import { startServices, stopServices, isRunning } from "../lib/services.js";
import { prepareSelfHosted } from "../lib/prepare-self-hosted.js";
import { readSavedPorts } from "../lib/secrets.js";
import { DEFAULT_PORTS, WEB_URL } from "../lib/constants.js";
import { waitForServer } from "../lib/register.js";
import { startSavedDaemons, stopSavedDaemons } from "../lib/daemon.js";

export function updateCommand(): Command {
  return new Command("update")
    .description("Update Alook to the latest version")
    .action(async () => {
      console.log("Updating Alook...\n");

      const ports = readSavedPorts() ?? DEFAULT_PORTS;
      const servicesWereRunning = isRunning();

      const daemonStopResult = stopSavedDaemons();
      if (daemonStopResult.failed.length > 0) {
        console.warn(`Could not stop daemon(s): ${daemonStopResult.failed.join(", ")}`);
      }
      if (servicesWereRunning) {
        console.log("Stopping running services...");
        stopServices();
      }

      prepareSelfHosted(ports, true);

      if (servicesWereRunning) {
        console.log("Restarting services...");
        await startServices(ports);
        await waitForServer(WEB_URL(ports.web));
        const daemonStartResult = startSavedDaemons();
        if (daemonStartResult.failed.length > 0) {
          console.warn(`Could not start daemon(s): ${daemonStartResult.failed.join(", ")}`);
        }
      }

      console.log("\n✓ Update complete.");
      if (!servicesWereRunning) {
        console.log("Run 'npx @alook/app start' to start services.");
      }
    });
}
