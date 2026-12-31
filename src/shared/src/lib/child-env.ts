const SCRUBBED_EXACT = new Set([
  "ALOOK_MACHINE_KEY",
  "ALOOK_ACCESS_CODE",
  "ALOOK_PAGE_SERVICE_KEY",
  "ALOOK_PROXY_CONFIG",
  "ALOOK_DESKTOP_NATIVE_REBIND_SECRET",
  "NPM_CONFIG_PACKAGE",
]);
const SCRUBBED_PREFIXES = ["ALOOK_PROXY_TOKEN", "ALOOK_LOCAL_BRIDGE_TOKEN"] as const;

function isScrubbedChildEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return SCRUBBED_EXACT.has(upper) || SCRUBBED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function readPathEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  let emptyFallback: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== "PATH" || value === undefined) continue;
    if (value.length > 0) return value;
    emptyFallback = "";
  }
  return emptyFallback;
}

export function consumeEnvVarCaseInsensitive(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const upper = name.toUpperCase();
  let value: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== upper) continue;
    const trimmed = env[key]?.trim();
    if (!value && trimmed) value = trimmed;
    delete env[key];
  }
  return value;
}

export function scrubSensitiveProcessEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (isScrubbedChildEnvKey(key)) delete env[key];
  }
}

export function sanitizeChildEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !isScrubbedChildEnvKey(key)) result[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(result)) if (existing.toUpperCase() === upper) delete result[existing];
      if (value !== undefined) result[key] = value;
    }
  }
  return result as NodeJS.ProcessEnv;
}
