import type { DevPortProfile } from "@alook/shared";
import { SELF_HOSTED_SERVICES, addServicePortOptions, portsEqual, servicePortsFromOptions } from "../lib/service-topology.js";
import { Command } from "commander";
import { checkPorts } from "../lib/checks.js";
import { isInstalled } from "../lib/install.js";
import { ensureSecrets, readSavedPorts, writeSavedPorts } from "../lib/secrets.js";
import { startServices, isRunning } from "../lib/services.js";
import { patchWranglerConfigs } from "../lib/wrangler-config.js";
import { DEFAULT_PORTS, WEB_URL } from "../lib/constants.js";
import { waitForServer } from "../lib/register.js";
import { startSavedDaemons } from "../lib/daemon.js";

function resolveStartPorts(command: Command, opts: Record<string, string>): {
  ports: DevPortProfile;
  portsChanged: boolean;
} {
  const saved = readSavedPorts();
  const parsed = servicePortsFromOptions(opts);
  const base = saved ?? DEFAULT_PORTS;
  const ports = Object.fromEntries(
    SELF_HOSTED_SERVICES.map((service) => [
      service.key,
      command.getOptionValueSource(service.argument) === "cli"
        ? parsed[service.key]
        : base[service.key],
    ]),
  ) as unknown as DevPortProfile;
  const portsChanged = saved ? !portsEqual(ports, saved) : !portsEqual(ports, DEFAULT_PORTS);
  return { ports, portsChanged };
}

export function startCommand(): Command {
  const command = addServicePortOptions(new Command("start").description("Start Alook services"), DEFAULT_PORTS);
  return command.action(async (opts) => {
    if (!isInstalled()) {
      console.error("Error: Alook not installed. Run 'npx @alook/app onboard' first.");
      process.exit(1);
    }

    const { ports, portsChanged } = resolveStartPorts(command, opts);

    const alreadyRunning = isRunning();
    if (alreadyRunning) {
      console.log("Services already running.");
    } else {
      await checkPorts(ports);
      if (!process.env.ALOOK_PROJECT_ROOT && portsChanged) {
        ensureSecrets(ports.web);
        patchWranglerConfigs(ports);
        writeSavedPorts(ports);
      }
      await startServices(ports, { foreground: !!process.env.ALOOK_PROJECT_ROOT });
      await waitForServer(WEB_URL(ports.web));
    }

    const daemonResult = startSavedDaemons();
    if (daemonResult.failed.length > 0) {
      console.warn(`Could not start daemon(s): ${daemonResult.failed.join(", ")}`);
    }

    console.log(`\nDashboard: ${WEB_URL(ports.web)}`);
  });
}
