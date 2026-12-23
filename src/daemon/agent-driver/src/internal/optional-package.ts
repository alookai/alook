import { createRequire } from "node:module";
import { realpathSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveCommandOnPath } from "./probe.js";

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}

export function installationLocations(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): readonly string[] {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const bases = [import.meta.url];
  for (const binary of [process.execPath, resolveCommandOnPath("npm", { env })]) {
    if (!binary) continue;
    bases.push(binary);
    try {
      bases.push(realpathSync(binary));
    } catch { continue; }
  }
  for (const executable of [process.execPath, realpathSync(process.execPath)]) {
    const directory = dirname(executable);
    bases.push(join(directory, "__alook_sdk_loader__.cjs"), join(directory, "..", "lib", "__alook_sdk_loader__.cjs"));
  }
  const prefix = env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX;
  if (prefix) bases.push(join(prefix, "__alook_sdk_loader__.cjs"), join(prefix, "lib", "__alook_sdk_loader__.cjs"));
  if (platform === "win32") {
    const appData = readEnvCaseInsensitive(env, "APPDATA");
    if (appData) {
      bases.push(join(appData, "npm", "__alook_sdk_loader__.cjs"));
    }
  }
  return [...new Set(bases)];
}

export function resolveOptionalPackage(
  name: string,
  locations: readonly string[] = installationLocations(),
): { entry: string; version?: string } | undefined {
  for (const base of locations) {
    try {
      const entry = createRequire(base).resolve(name);
      let directory = dirname(entry);
      while (true) {
        try {
          const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name?: string; version?: string };
          if (manifest.name === name) return { entry, version: manifest.version };
        } catch { }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
      return { entry };
    } catch { continue; }
  }
  return undefined;
}
