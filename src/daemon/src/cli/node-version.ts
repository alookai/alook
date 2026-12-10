export const MIN_NODE_VERSION = [22, 12, 0] as const;

export const MIN_NODE_VERSION_LABEL = "22.12";

export interface ParsedNodeVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/;

export function parseNodeVersion(raw: string): ParsedNodeVersion | null {
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
  };
}

export function isSupportedNodeVersion(raw: string): boolean {
  const parsed = parseNodeVersion(raw);
  if (!parsed) return false;
  const [minMajor, minMinor, minPatch] = MIN_NODE_VERSION;
  if (parsed.major !== minMajor) return parsed.major > minMajor;
  if (parsed.minor !== minMinor) return parsed.minor > minMinor;
  if (parsed.patch !== minPatch) return parsed.patch > minPatch;
  return parsed.prerelease === null;
}

export function formatUnsupportedNodeMessage(raw: string): string {
  const trimmed = raw.trim();
  const detected = trimmed ? `v${trimmed.replace(/^v/i, "")}` : "unknown";
  return `Error: @alook/daemon requires Node.js >= ${MIN_NODE_VERSION_LABEL} (detected ${detected}). Upgrade Node.js to ${MIN_NODE_VERSION_LABEL} or newer (or switch your active version with nvm/fnm/volta) and try again.`;
}

export function checkSupportedNodeVersion(
  raw: string = process.versions.node,
): { ok: true } | { ok: false; message: string } {
  if (isSupportedNodeVersion(raw)) return { ok: true };
  return { ok: false, message: formatUnsupportedNodeMessage(raw) };
}
