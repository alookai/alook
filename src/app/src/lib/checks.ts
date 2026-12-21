import type { DevPortProfile } from "@alook/shared";
import { SELF_HOSTED_SERVICES } from "./service-topology.js";
import { createConnection } from "net";

export function checkNodeVersion(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) {
    console.error(`Error: Node.js >= 22.12 required (found ${process.versions.node})`);
    process.exit(1);
  }
}

export async function checkPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = createConnection({ port, host: "127.0.0.1" });
    conn.on("connect", () => { conn.destroy(); resolve(false); });
    conn.on("error", () => { resolve(true); });
  });
}

export async function checkPorts(ports: DevPortProfile): Promise<void> {
  const checks = SELF_HOSTED_SERVICES.map((service) => ({ name: service.directory, port: ports[service.key] }));

  for (const { name, port } of checks) {
    const available = await checkPort(port);
    if (!available) {
      console.error(`Error: port ${port} (${name}) is already in use.`);
      console.error(`Use --port-web, --port-api, --port-email, --port-ws, and --port-wake to specify alternative ports.`);
      process.exit(1);
    }
  }
}
