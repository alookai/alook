import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

export const DAEMON_MINISIGN_PUBLIC_KEYS = [
  "RWT8m33rlQbJLuXevzbPAf4wXnykOLORd9WOMEhyIQz6fVq7ebHx/a9W",
] as const;

export type ManagedReleaseChannel = "stable" | "prerelease";

export interface MinisignParsedPublicKey {
  readonly keyId: Buffer;
  readonly publicKey: KeyObject;
}

export interface MinisignParsedSignature {
  readonly keyId: Buffer;
  readonly signature: Buffer;
  readonly trustedComment: string;
  readonly trustedFields: ReadonlyMap<string, string>;
  readonly timestamp: number;
  readonly file: string;
  readonly version: string;
  readonly minSecurityVersion?: string;
  readonly globalSignature: Buffer;
}

export interface ManagedDaemonManifestDaemonEntry {
  readonly version: string;
  readonly minSecurityVersion: string;
  readonly tag: string;
  readonly url: string;
  readonly fallbackUrl?: string;
  readonly sigUrl: string;
  readonly fallbackSigUrl?: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface ManagedDaemonManifest {
  readonly schemaVersion: 1;
  readonly channel: ManagedReleaseChannel;
  readonly publishedAt: string;
  readonly daemon: ManagedDaemonManifestDaemonEntry;
}

export interface ManagedVerifiedManifestResult {
  readonly manifest: ManagedDaemonManifest;
  readonly signature: MinisignParsedSignature;
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

interface ParsedManagedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export function parseManagedSemver(raw: string): ParsedManagedSemver | null {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  return { major, minor, patch, prerelease };
}

export function compareManagedSemver(leftRaw: string, rightRaw: string): number {
  const left = parseManagedSemver(leftRaw);
  const right = parseManagedSemver(rightRaw);
  if (!left || !right) {
    throw new Error(`Invalid semantic version comparison: ${leftRaw} vs ${rightRaw}`);
  }
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const maxLen = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= left.prerelease.length) return -1;
    if (i >= right.prerelease.length) return 1;
    const a = left.prerelease[i]!;
    const b = right.prerelease[i]!;
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(a) - Number(b);
    if (aNum) return -1;
    if (bNum) return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

export function managedSemverGte(left: string, right: string): boolean {
  return compareManagedSemver(left, right) >= 0;
}

export function managedSemverGt(left: string, right: string): boolean {
  return compareManagedSemver(left, right) > 0;
}

function decodeCanonicalBase64(value: string, label: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error(`${label} is not canonical base64`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`${label} is not canonical base64`);
  }
  return decoded;
}

export function parseMinisignPublicKey(encoded: string): MinisignParsedPublicKey {
  const trimmed = encoded.trim();
  const lines = trimmed.split(/\r?\n/);
  const keyLine = lines.length === 2 && lines[0]!.startsWith("untrusted comment: ")
    ? lines[1]!.trim()
    : trimmed;
  const packet = decodeCanonicalBase64(keyLine, "Minisign public key");
  if (packet.length !== 42) {
    throw new Error(`Minisign public key must be 42 bytes (got ${packet.length})`);
  }
  const alg = packet.subarray(0, 2).toString("ascii");
  if (alg !== "Ed" && alg !== "ED") {
    throw new Error(`Unsupported Minisign public key algorithm: ${alg}`);
  }
  return {
    keyId: packet.subarray(2, 10),
    publicKey: createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, packet.subarray(10)]),
      format: "der",
      type: "spki",
    }),
  };
}

export function parseMinisignSignature(contents: string): MinisignParsedSignature {
  const normalized = contents.replace(/\r?\n$/, "");
  const lines = normalized.split(/\r?\n/);
  if (
    lines.length !== 4
    || !lines[0]!.startsWith("untrusted comment: ")
    || !lines[2]!.startsWith("trusted comment: ")
  ) {
    throw new Error("Minisign signature must contain exactly four lines");
  }
  const packet = decodeCanonicalBase64(lines[1]!, "Minisign signature packet");
  const globalSignature = decodeCanonicalBase64(lines[3]!, "Minisign global signature");
  if (packet.length !== 74 || globalSignature.length !== 64) {
    throw new Error("Invalid Minisign signature packet length");
  }
  const algorithm = packet.subarray(0, 2).toString("ascii");
  if (algorithm !== "ED") {
    throw new Error("Legacy non-prehashed Minisign signatures are not accepted");
  }
  const trustedComment = lines[2]!.slice("trusted comment: ".length);
  const trustedFields = new Map<string, string>();
  for (const part of trustedComment.split("\t")) {
    if (part === "hashed") continue;
    const colonIndex = part.indexOf(":");
    if (colonIndex <= 0) {
      throw new Error("Malformed Minisign trusted comment field");
    }
    const key = part.slice(0, colonIndex);
    const val = part.slice(colonIndex + 1);
    if (!val || trustedFields.has(key)) {
      throw new Error(`Invalid or duplicate Minisign trusted comment field: ${key}`);
    }
    trustedFields.set(key, val);
  }
  const rawTimestamp = trustedFields.get("timestamp");
  const file = trustedFields.get("file");
  const version = trustedFields.get("version");
  if (!rawTimestamp || !/^[1-9]\d*$/.test(rawTimestamp) || !file || !version) {
    throw new Error("Minisign trusted comment must bind timestamp, file, and version");
  }
  const timestamp = Number(rawTimestamp);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error("Minisign trusted comment timestamp is out of range");
  }
  return {
    keyId: packet.subarray(2, 10),
    signature: packet.subarray(10),
    trustedComment,
    trustedFields,
    timestamp,
    file,
    version,
    ...(trustedFields.has("min_security_version")
      ? { minSecurityVersion: trustedFields.get("min_security_version") }
      : {}),
    globalSignature,
  };
}

export function verifyMinisignBytes(options: {
  readonly data: Uint8Array;
  readonly signatureText: string;
  readonly publicKeys?: readonly string[];
  readonly expectedFile?: string;
  readonly expectedVersion?: string;
  readonly expectedMinSecurityVersion?: string;
}): MinisignParsedSignature {
  const keys = (options.publicKeys ?? DAEMON_MINISIGN_PUBLIC_KEYS).map(parseMinisignPublicKey);
  if (keys.length === 0) {
    throw new Error("At least one Minisign public key is required");
  }
  const parsedSig = parseMinisignSignature(options.signatureText);
  if (options.expectedFile && parsedSig.file !== options.expectedFile) {
    throw new Error(`Minisign trusted file mismatch: expected ${options.expectedFile}, got ${parsedSig.file}`);
  }
  if (options.expectedVersion && parsedSig.version !== options.expectedVersion) {
    throw new Error(`Minisign trusted version mismatch: expected ${options.expectedVersion}, got ${parsedSig.version}`);
  }
  if (
    options.expectedMinSecurityVersion
    && parsedSig.minSecurityVersion !== options.expectedMinSecurityVersion
  ) {
    throw new Error(
      `Minisign trusted min_security_version mismatch: expected ${options.expectedMinSecurityVersion}, got ${parsedSig.minSecurityVersion ?? "<missing>"}`,
    );
  }

  const matchingKeys = keys.filter((entry) => entry.keyId.equals(parsedSig.keyId));
  if (matchingKeys.length === 0) {
    throw new Error("Minisign signature key ID does not match any trusted public key");
  }

  const digest = createHash("blake2b512").update(options.data).digest();
  const globalPayload = Buffer.concat([
    parsedSig.signature,
    Buffer.from(parsedSig.trustedComment, "utf8"),
  ]);

  for (const keyEntry of matchingKeys) {
    const fileOk = verify(null, digest, keyEntry.publicKey, parsedSig.signature);
    if (!fileOk) continue;
    const globalOk = verify(null, globalPayload, keyEntry.publicKey, parsedSig.globalSignature);
    if (!globalOk) {
      throw new Error("Invalid Minisign global signature over trusted comment");
    }
    return parsedSig;
  }

  throw new Error("Invalid Minisign file signature");
}

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || (process.env.NODE_ENV === "test" && parsed.protocol === "http:");
  } catch {
    return false;
  }
}

export function verifySignedDaemonManifest(options: {
  readonly manifestBytes: Uint8Array;
  readonly signatureText: string;
  readonly channel: ManagedReleaseChannel;
  readonly publicKeys?: readonly string[];
  readonly minAllowedTimestamp?: number;
  readonly minAllowedSecurityVersion?: string;
}): ManagedVerifiedManifestResult {
  const expectedFilename = options.channel === "prerelease" ? "manifest-prerelease.json" : "manifest.json";
  const verifiedSig = verifyMinisignBytes({
    data: options.manifestBytes,
    signatureText: options.signatureText,
    publicKeys: options.publicKeys,
    expectedFile: expectedFilename,
  });

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(options.manifestBytes));
  } catch {
    throw new Error("Signed daemon manifest is not valid UTF-8 JSON");
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error("Signed daemon manifest must be a JSON object");
  }
  const obj = parsedRaw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || obj.channel !== options.channel || typeof obj.publishedAt !== "string") {
    throw new Error("Signed daemon manifest header fields are invalid");
  }
  if (!obj.daemon || typeof obj.daemon !== "object" || Array.isArray(obj.daemon)) {
    throw new Error("Signed daemon manifest is missing daemon entry");
  }
  const daemon = obj.daemon as Record<string, unknown>;
  if (
    typeof daemon.version !== "string"
    || !parseManagedSemver(daemon.version)
    || typeof daemon.minSecurityVersion !== "string"
    || !parseManagedSemver(daemon.minSecurityVersion)
    || typeof daemon.tag !== "string"
    || daemon.tag !== `daemon-v${daemon.version}`
    || !isSafeHttpsUrl(daemon.url)
    || !isSafeHttpsUrl(daemon.sigUrl)
    || (daemon.fallbackUrl !== undefined && !isSafeHttpsUrl(daemon.fallbackUrl))
    || (daemon.fallbackSigUrl !== undefined && !isSafeHttpsUrl(daemon.fallbackSigUrl))
    || typeof daemon.sha256 !== "string"
    || !SHA256_HEX_RE.test(daemon.sha256)
    || typeof daemon.sizeBytes !== "number"
    || !Number.isSafeInteger(daemon.sizeBytes)
    || daemon.sizeBytes <= 0
  ) {
    throw new Error("Signed daemon manifest daemon fields are invalid");
  }

  if (verifiedSig.version !== daemon.version) {
    throw new Error(`Manifest signature version mismatch: ${verifiedSig.version} vs ${daemon.version}`);
  }
  if (!verifiedSig.minSecurityVersion || verifiedSig.minSecurityVersion !== daemon.minSecurityVersion) {
    throw new Error("Manifest signature min_security_version mismatch");
  }
  if (!managedSemverGte(daemon.version, daemon.minSecurityVersion)) {
    throw new Error(`Manifest daemon version ${daemon.version} is below its own minSecurityVersion ${daemon.minSecurityVersion}`);
  }
  if (
    options.minAllowedTimestamp !== undefined
    && verifiedSig.timestamp < options.minAllowedTimestamp
  ) {
    throw new Error(
      `Manifest timestamp downgrade rejected (${verifiedSig.timestamp} < ${options.minAllowedTimestamp})`,
    );
  }
  if (
    options.minAllowedSecurityVersion !== undefined
    && !managedSemverGte(daemon.version, options.minAllowedSecurityVersion)
  ) {
    throw new Error(
      `Manifest version ${daemon.version} violates security floor ${options.minAllowedSecurityVersion}`,
    );
  }

  return {
    manifest: {
      schemaVersion: 1,
      channel: options.channel,
      publishedAt: obj.publishedAt,
      daemon: {
        version: daemon.version,
        minSecurityVersion: daemon.minSecurityVersion,
        tag: daemon.tag,
        url: daemon.url,
        ...(typeof daemon.fallbackUrl === "string" ? { fallbackUrl: daemon.fallbackUrl } : {}),
        sigUrl: daemon.sigUrl,
        ...(typeof daemon.fallbackSigUrl === "string" ? { fallbackSigUrl: daemon.fallbackSigUrl } : {}),
        sha256: daemon.sha256,
        sizeBytes: daemon.sizeBytes,
      },
    },
    signature: verifiedSig,
  };
}
