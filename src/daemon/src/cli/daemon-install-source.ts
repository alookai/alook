export type DaemonInstallSource = "managed-slot" | "npm";

export const ALOOK_INSTALL_SOURCE_ENV = "ALOOK_INSTALL_SOURCE";

export function parseDaemonInstallSource(raw: unknown): DaemonInstallSource | null {
  if (raw === "managed-slot" || raw === "npm") return raw;
  return null;
}

export function resolveDaemonInstallSource(options?: {
  explicit?: unknown;
  env?: NodeJS.ProcessEnv;
}): DaemonInstallSource {
  const fromExplicit = parseDaemonInstallSource(options?.explicit);
  if (fromExplicit) return fromExplicit;
  const fromEnv = parseDaemonInstallSource((options?.env ?? process.env)[ALOOK_INSTALL_SOURCE_ENV]?.trim());
  return fromEnv ?? "npm";
}

export function isManagedSlotInstall(source?: DaemonInstallSource): boolean {
  return source === "managed-slot";
}
