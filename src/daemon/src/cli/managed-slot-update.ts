import { ALOOK_INSTALL_SOURCE_ENV, type DaemonInstallSource } from "./daemon-install-source.js";
import {
  ALOOK_MANAGED_ROOT_ENV,
  ALOOK_RELEASE_BASE_URL_ENV,
  ALOOK_RELEASE_CHANNEL_ENV,
  extractManagedSlotArchive,
  garbageCollectManagedSlots,
  isManagedRollbackAllowed,
  MANAGED_SLOT_ARCHIVE_LIMITS,
  readManagedCurrentPointer,
  resolveDefaultManagedRoot,
  withManagedCurrentLock,
  writeManagedCurrentPointer,
} from "./managed-slot-store.js";
import {
  managedSemverGt,
  managedSemverGte,
  verifySignedDaemonManifest,
  type ManagedReleaseChannel,
} from "./managed-slot-verify.js";

export const DEFAULT_MANAGED_RELEASE_BASE_URL = "https://releases.alook.ai";
const MANIFEST_MAX_BYTES = 256 * 1024;
const MINISIG_MAX_BYTES = 4 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

export type ManagedSlotFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export function parseManagedReleaseChannel(raw: unknown): ManagedReleaseChannel | null {
  if (raw === "stable" || raw === "prerelease") return raw;
  return null;
}

export function resolveManagedReleaseChannel(options?: {
  readonly explicit?: unknown;
  readonly env?: NodeJS.ProcessEnv;
  readonly currentVersion?: string;
}): ManagedReleaseChannel {
  const fromExplicit = parseManagedReleaseChannel(options?.explicit);
  if (fromExplicit) return fromExplicit;
  const fromEnv = parseManagedReleaseChannel((options?.env ?? process.env)[ALOOK_RELEASE_CHANNEL_ENV]?.trim());
  if (fromEnv) return fromEnv;
  return options?.currentVersion?.includes("-") ? "prerelease" : "stable";
}

export function resolveManagedReleaseBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[ALOOK_RELEASE_BASE_URL_ENV]?.trim();
  if (!raw) return DEFAULT_MANAGED_RELEASE_BASE_URL;
  return raw.replace(/\/+$/, "");
}

async function fetchBoundedBytes(
  url: string,
  maxBytes: number,
  fetchFn: ManagedSlotFetchFn,
): Promise<Uint8Array> {
  const response = await fetchFn(url, {
    method: "GET",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  }
  const declared = response.headers.get("content-length");
  if (declared && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    throw new Error(`Upstream response exceeded byte cap (${maxBytes}): ${url}`);
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Upstream body exceeded byte cap (${maxBytes}): ${url}`);
  }
  return buffer;
}

async function fetchWithFallback(
  primaryUrl: string,
  fallbackUrl: string | undefined,
  maxBytes: number,
  fetchFn: ManagedSlotFetchFn,
): Promise<Uint8Array> {
  try {
    return await fetchBoundedBytes(primaryUrl, maxBytes, fetchFn);
  } catch (primaryError) {
    if (!fallbackUrl) throw primaryError;
    return await fetchBoundedBytes(fallbackUrl, maxBytes, fetchFn);
  }
}

export type ManagedSlotPrepareResult =
  | { readonly status: "up_to_date"; readonly version: string }
  | {
      readonly status: "ready";
      readonly version: string;
      readonly minSecurityVersion: string;
      readonly manifestTimestamp: number;
      readonly slotDir: string;
      readonly cliEntryPath: string;
    };

export async function prepareManagedSlotReplacement(options: {
  readonly managedRoot?: string;
  readonly currentVersion: string;
  readonly channel?: ManagedReleaseChannel;
  readonly releaseBaseUrl?: string;
  readonly publicKeys?: readonly string[];
  readonly fetchFn?: ManagedSlotFetchFn;
}): Promise<ManagedSlotPrepareResult> {
  const managedRoot = options.managedRoot ?? resolveDefaultManagedRoot();
  const channel = options.channel ?? resolveManagedReleaseChannel({ currentVersion: options.currentVersion });
  const baseUrl = (options.releaseBaseUrl ?? resolveManagedReleaseBaseUrl()).replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);

  const manifestFile = channel === "prerelease" ? "manifest-prerelease.json" : "manifest.json";
  const [manifestBytes, sigBytes] = await Promise.all([
    fetchBoundedBytes(`${baseUrl}/daemon/${manifestFile}`, MANIFEST_MAX_BYTES, fetchFn),
    fetchBoundedBytes(`${baseUrl}/daemon/${manifestFile}.minisig`, MINISIG_MAX_BYTES, fetchFn),
  ]);

  const existingPointer = readManagedCurrentPointer(managedRoot);
  const verified = verifySignedDaemonManifest({
    manifestBytes,
    signatureText: new TextDecoder("utf-8", { fatal: true }).decode(sigBytes),
    channel,
    publicKeys: options.publicKeys,
    minAllowedTimestamp: existingPointer?.highestManifestTimestamp,
    minAllowedSecurityVersion: existingPointer?.minSecurityVersion,
  });

  const target = verified.manifest.daemon;
  if (!managedSemverGt(target.version, options.currentVersion)) {
    return { status: "up_to_date", version: target.version };
  }

  const [tarballBytes, tarballSigBytes] = await Promise.all([
    fetchWithFallback(
      target.url,
      target.fallbackUrl,
      Math.min(target.sizeBytes, MANAGED_SLOT_ARCHIVE_LIMITS.maxCompressedBytes),
      fetchFn,
    ),
    fetchWithFallback(target.sigUrl, target.fallbackSigUrl, MINISIG_MAX_BYTES, fetchFn),
  ]);

  if (tarballBytes.byteLength !== target.sizeBytes) {
    throw new Error(`Managed slot archive size mismatch: expected ${target.sizeBytes}, got ${tarballBytes.byteLength}`);
  }

  const extracted = extractManagedSlotArchive({
    archiveBytes: tarballBytes,
    expectedSha256: target.sha256,
    signatureText: new TextDecoder("utf-8", { fatal: true }).decode(tarballSigBytes),
    version: target.version,
    managedRoot,
    publicKeys: options.publicKeys,
  });

  return {
    status: "ready",
    version: target.version,
    minSecurityVersion: target.minSecurityVersion,
    manifestTimestamp: verified.signature.timestamp,
    slotDir: extracted.slotDir,
    cliEntryPath: extracted.cliEntryPath,
  };
}

export async function commitManagedSlotCurrentPointer(options: {
  readonly managedRoot: string;
  readonly nextVersion: string;
  readonly previousVersion: string;
  readonly minSecurityVersion?: string;
  readonly manifestTimestamp?: number;
}): Promise<void> {
  await withManagedCurrentLock(options.managedRoot, () => {
    const existing = readManagedCurrentPointer(options.managedRoot);
    const floorMinSec = existing?.minSecurityVersion
      ? (options.minSecurityVersion && managedSemverGte(options.minSecurityVersion, existing.minSecurityVersion)
        ? options.minSecurityVersion
        : existing.minSecurityVersion)
      : (options.minSecurityVersion ?? options.nextVersion);
    const highestTs = Math.max(
      existing?.highestManifestTimestamp ?? 0,
      options.manifestTimestamp ?? 0,
    );
    writeManagedCurrentPointer(options.managedRoot, {
      schemaVersion: 1,
      ...(existing?.nodeVersion ? { nodeVersion: existing.nodeVersion } : {}),
      currentSlot: options.nextVersion,
      previousSlot: options.previousVersion,
      minSecurityVersion: floorMinSec,
      highestManifestTimestamp: highestTs,
      updatedAt: new Date().toISOString(),
    });
  });

  try {
    garbageCollectManagedSlots(options.managedRoot);
  } catch {
    // Best-effort post-swap GC cannot fail a completed replacement.
  }
}

export function resolveManagedLaunchFields(options: {
  readonly installSource: DaemonInstallSource;
  readonly persisted?: { readonly machineId?: string; readonly managedRoot?: unknown; readonly releaseChannel?: unknown } | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly daemonVersion: string;
}): { readonly managedRoot?: string; readonly releaseChannel?: ManagedReleaseChannel } {
  if (options.installSource !== "managed-slot") return {};
  const persistedRoot = typeof options.persisted?.managedRoot === "string" && options.persisted.managedRoot.trim().length > 0
    ? options.persisted.managedRoot.trim()
    : undefined;
  return {
    managedRoot: persistedRoot || resolveDefaultManagedRoot(options.env ?? process.env),
    releaseChannel: resolveManagedReleaseChannel({
      explicit: options.persisted?.releaseChannel,
      env: options.env ?? process.env,
      currentVersion: options.daemonVersion,
    }),
  };
}

export function applyManagedResumeEnv(
  env: NodeJS.ProcessEnv,
  record: { readonly installSource?: DaemonInstallSource; readonly managedRoot?: string; readonly releaseChannel?: ManagedReleaseChannel },
): NodeJS.ProcessEnv {
  if (record.installSource === "managed-slot") {
    env[ALOOK_INSTALL_SOURCE_ENV] = "managed-slot";
    if (record.managedRoot) env[ALOOK_MANAGED_ROOT_ENV] = record.managedRoot;
    if (record.releaseChannel) env[ALOOK_RELEASE_CHANNEL_ENV] = record.releaseChannel;
  }
  return env;
}

export function resolveManagedRollbackCommand(options: {
  readonly managedRoot: string;
  readonly priorVersion: string;
  readonly nodeExecPath?: string;
}): { readonly file: string; readonly cliEntryPath: string } {
  const check = isManagedRollbackAllowed(options.managedRoot, options.priorVersion);
  if (!check.allowed || !check.cliEntryPath) {
    throw new Error(`Managed slot rollback refused: ${check.reason ?? "unknown"}`);
  }
  return {
    file: options.nodeExecPath ?? process.execPath,
    cliEntryPath: check.cliEntryPath,
  };
}
