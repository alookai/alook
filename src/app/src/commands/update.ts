import { Command } from "commander";
import { startServices, stopServices, isRunning } from "../lib/services.js";
import { prepareSelfHosted } from "../lib/prepare-self-hosted.js";
import { readSavedPorts } from "../lib/secrets.js";
import { DEFAULT_PORTS } from "../lib/constants.js";

export function updateCommand(): Command {
  return new Command("update")
    .description("Update Alook to the latest version")
    .action(async () => {
      console.log("Updating Alook...\n");

      const ports = readSavedPorts() ?? DEFAULT_PORTS;
      const servicesWereRunning = isRunning();
      if (servicesWereRunning) {
        console.log("Stopping running services...");
        stopServices();
      }

      prepareSelfHosted(ports, true);

      if (servicesWereRunning) {
        console.log("Restarting services...");
        await startServices(ports);
      }

      console.log("\n✓ Update complete.");
      if (!servicesWereRunning) {
        console.log("Run 'npx @alook/app start' to start services.");
      }
    });
}
