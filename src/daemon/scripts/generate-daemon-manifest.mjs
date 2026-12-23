import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RELEASE_HOST = "https://releases.alook.ai";
const DEFAULT_GITHUB_REPO = "alookai/alook";
const DEFAULT_PUBKEY = "RWT8m33rlQbJLuXevzbPAf4wXnykOLORd9WOMEhyIQz6fVq7ebHx/a9W";
export const DEFAULT_MIN_SECURITY_VERSION = "0.1.113";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function compareSimpleSemver(left, right) {
  const parse = (value) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
    if (!m) return null;
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ? m[4].split(".") : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    if (a.pre[i] === b.pre[i]) continue;
    const aNum = /^\d+$/.test(a.pre[i]);
    const bNum = /^\d+$/.test(b.pre[i]);
    if (aNum && bNum) return Number(a.pre[i]) - Number(b.pre[i]);
    if (aNum) return -1;
    if (bNum) return 1;
    return a.pre[i] < b.pre[i] ? -1 : 1;
  }
  return 0;
}

function decodeCanonicalBase64(value, label) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error(`${label} is not canonical base64`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`${label} is not canonical base64`);
  }
  return decoded;
}

function parseRawMinisignPublicKey(encodedKey) {
  const trimmed = encodedKey.trim();
  const lines = trimmed.split(/\r?\n/);
  const keyLine = lines.length === 2 && lines[0].startsWith("untrusted comment: ") ? lines[1].trim() : trimmed;
  const packet = decodeCanonicalBase64(keyLine, "Minisign public key");
  if (packet.length !== 42) {
    throw new Error(`Minisign public key packet must be 42 bytes (got ${packet.length})`);
  }
  const algorithm = packet.subarray(0, 2).toString("ascii");
  if (algorithm !== "Ed" && algorithm !== "ED") {
    throw new Error(`Unsupported Minisign key algorithm: ${algorithm}`);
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

function parseMinisigFile(contents) {
  const lines = contents.replace(/\r?\n$/, "").split(/\r?\n/);
  if (
    lines.length !== 4
    || !lines[0].startsWith("untrusted comment: ")
    || !lines[2].startsWith("trusted comment: ")
  ) {
    throw new Error("Minisign signature must contain exactly four lines");
  }
  const packet = decodeCanonicalBase64(lines[1], "Minisign signature packet");
  const globalSignature = decodeCanonicalBase64(lines[3], "Minisign global signature");
  if (packet.length !== 74 || globalSignature.length !== 64) {
    throw new Error("Invalid Minisign signature packet length");
  }
  const algorithm = packet.subarray(0, 2).toString("ascii");
  if (algorithm !== "ED") {
    throw new Error(`Expected prehashed ED Minisign signature (got ${algorithm})`);
  }
  const trustedComment = lines[2].slice("trusted comment: ".length);
  return {
    keyId: packet.subarray(2, 10),
    signature: packet.subarray(10),
    trustedComment,
    globalSignature,
  };
}

function verifySignatureAgainstFile({ filePath, sigPath, pubkey, expectedFile, expectedVersion, expectedMinSecurityVersion }) {
  const parsedKey = parseRawMinisignPublicKey(pubkey);
  const parsedSig = parseMinisigFile(readFileSync(sigPath, "utf8"));
  if (!parsedKey.keyId.equals(parsedSig.keyId)) {
    throw new Error(`Minisign key ID mismatch for ${sigPath}`);
  }
  const fields = new Map();
  for (const pair of parsedSig.trustedComment.split("\t")) {
    if (pair === "hashed") continue;
    const colon = pair.indexOf(":");
    if (colon <= 0) {
      throw new Error(`Malformed trusted comment field in ${sigPath}: ${pair}`);
    }
    fields.set(pair.slice(0, colon), pair.slice(colon + 1));
  }
  const timestamp = fields.get("timestamp");
  if (!timestamp || !/^[1-9]\d*$/.test(timestamp)) {
    throw new Error(`Invalid trusted comment timestamp in ${sigPath}`);
  }
  if (expectedFile && fields.get("file") !== expectedFile) {
    throw new Error(`Trusted file mismatch in ${sigPath}: expected ${expectedFile}, got ${fields.get("file")}`);
  }
  if (expectedVersion && fields.get("version") !== expectedVersion) {
    throw new Error(`Trusted version mismatch in ${sigPath}: expected ${expectedVersion}, got ${fields.get("version")}`);
  }
  if (expectedMinSecurityVersion && fields.get("min_security_version") !== expectedMinSecurityVersion) {
    throw new Error(
      `Trusted min_security_version mismatch in ${sigPath}: expected ${expectedMinSecurityVersion}, got ${fields.get("min_security_version")}`,
    );
  }
  const fileDigest = createHash("blake2b512").update(readFileSync(filePath)).digest();
  if (!verify(null, fileDigest, parsedKey.publicKey, parsedSig.signature)) {
    throw new Error(`Invalid Minisign file signature: ${sigPath}`);
  }
  const globalPayload = Buffer.concat([parsedSig.signature, Buffer.from(parsedSig.trustedComment, "utf8")]);
  if (!verify(null, globalPayload, parsedKey.publicKey, parsedSig.globalSignature)) {
    throw new Error(`Invalid Minisign global signature: ${sigPath}`);
  }
  return {
    timestamp: Number(timestamp),
    file: fields.get("file"),
    version: fields.get("version"),
  };
}

export function generateDaemonManifest(options) {
  const pkg = JSON.parse(readFileSync(resolve(SCRIPTS_DIR, "../package.json"), "utf8"));
  const version = options.version || pkg.version;
  const channel = options.channel || (version.includes("-") ? "prerelease" : "stable");
  const minSecurityVersion = options.minSecurityVersion
    || (compareSimpleSemver(version, DEFAULT_MIN_SECURITY_VERSION) < 0 ? version : DEFAULT_MIN_SECURITY_VERSION);
  const releaseHost = (options.releaseHost || DEFAULT_RELEASE_HOST).replace(/\/+$/, "");
  const repo = options.repo || DEFAULT_GITHUB_REPO;
  const tag = `daemon-v${version}`;
  const tarballName = `alook-daemon-${version}.tar.gz`;
  const tarballBytes = readFileSync(resolve(options.tarball));
  const tarballSha256 = createHash("sha256").update(tarballBytes).digest("hex");
  const tarballSize = statSync(resolve(options.tarball)).size;

  const pins = JSON.parse(
    readFileSync(resolve(SCRIPTS_DIR, "node-runtime-pins.json"), "utf8"),
  );
  const nodeTag = `v${pins.version}`;
  const targets = {};
  for (const [targetKey, targetInfo] of Object.entries(pins.targets)) {
    targets[targetKey] = {
      url: `${releaseHost}/node/${nodeTag}/${targetInfo.file}`,
      fallbackUrl: `https://nodejs.org/dist/${nodeTag}/${targetInfo.file}`,
      sha256: targetInfo.sha256,
      sizeBytes: targetInfo.sizeBytes,
    };
  }

  const manifest = {
    schemaVersion: 1,
    channel,
    publishedAt: options.publishedAt || new Date().toISOString(),
    daemon: {
      version,
      minSecurityVersion,
      tag,
      url: `${releaseHost}/daemon/releases/${tag}/${tarballName}`,
      fallbackUrl: `https://github.com/${repo}/releases/download/${tag}/${tarballName}`,
      sigUrl: `${releaseHost}/daemon/releases/${tag}/${tarballName}.minisig`,
      fallbackSigUrl: `https://github.com/${repo}/releases/download/${tag}/${tarballName}.minisig`,
      sha256: tarballSha256,
      sizeBytes: tarballSize,
    },
    nodeRuntime: {
      version: pins.version,
      targets,
    },
  };

  if (options.out) {
    const outPath = resolve(options.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  return manifest;
}

function parseCliArgs(argv) {
  const opts = { pubkey: DEFAULT_PUBKEY };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--version") opts.version = argv[++i];
    else if (flag === "--channel") opts.channel = argv[++i];
    else if (flag === "--min-security-version") opts.minSecurityVersion = argv[++i];
    else if (flag === "--tarball") opts.tarball = argv[++i];
    else if (flag === "--out") opts.out = argv[++i];
    else if (flag === "--release-host") opts.releaseHost = argv[++i];
    else if (flag === "--repo") opts.repo = argv[++i];
    else if (flag === "--published-at") opts.publishedAt = argv[++i];
    else if (flag === "--verify-tarball-sig") opts.verifyTarballSig = argv[++i];
    else if (flag === "--verify-manifest") opts.verifyManifest = argv[++i];
    else if (flag === "--verify-manifest-sig") opts.verifyManifestSig = argv[++i];
    else if (flag === "--pubkey") opts.pubkey = argv[++i];
    else throw new Error(`Unknown flag: ${flag}`);
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.verifyTarballSig || opts.verifyManifestSig) {
    if (!opts.tarball || !opts.verifyTarballSig || !opts.verifyManifest || !opts.verifyManifestSig) {
      throw new Error("Verification mode requires --tarball, --verify-tarball-sig, --verify-manifest, and --verify-manifest-sig");
    }
    const manifest = JSON.parse(readFileSync(resolve(opts.verifyManifest), "utf8"));
    const version = manifest.daemon.version;
    const minSecurityVersion = manifest.daemon.minSecurityVersion;
    const manifestFilename = manifest.channel === "prerelease" ? "manifest-prerelease.json" : "manifest.json";
    const tarballName = `alook-daemon-${version}.tar.gz`;
    const tarballResult = verifySignatureAgainstFile({
      filePath: resolve(opts.tarball),
      sigPath: resolve(opts.verifyTarballSig),
      pubkey: opts.pubkey,
      expectedFile: tarballName,
      expectedVersion: version,
    });
    const manifestResult = verifySignatureAgainstFile({
      filePath: resolve(opts.verifyManifest),
      sigPath: resolve(opts.verifyManifestSig),
      pubkey: opts.pubkey,
      expectedFile: manifestFilename,
      expectedVersion: version,
      expectedMinSecurityVersion: minSecurityVersion,
    });
    process.stdout.write(`${JSON.stringify({ verified: true, tarball: tarballResult, manifest: manifestResult }, null, 2)}\n`);
  } else {
    if (!opts.tarball) throw new Error("--tarball is required");
    const manifest = generateDaemonManifest(opts);
    process.stdout.write(`${JSON.stringify({
      channel: manifest.channel,
      version: manifest.daemon.version,
      tag: manifest.daemon.tag,
      sha256: manifest.daemon.sha256,
      sizeBytes: manifest.daemon.sizeBytes,
      nodeVersion: manifest.nodeRuntime.version,
    }, null, 2)}\n`);
  }
}
