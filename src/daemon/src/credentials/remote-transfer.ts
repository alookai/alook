import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_BASE_DIR, daemonsDir } from "../cli/daemon-state.js";
import { LOCAL_BRIDGE_PATH_ENV, resolveLocalBridgeTokenPath } from "./local-paths.js";
import { scanAttachmentForPii } from "../pii/attachment-filter.js";
import type { PiiProxy } from "../pii/proxy.js";
import {
  REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES,
  REMOTE_TRANSFER_ID_RE,
  REMOTE_TRANSFER_MAX_BYTES,
  REMOTE_TRANSFER_MAX_CIPHER_BYTES,
} from "../server/contract.js";

const TRANSFER_AAD_PREFIX = "alook-transfer-v1:";
const TRANSFER_HTTP_TIMEOUT_MS = 25_000;
const READ_CHUNK_BYTES = 256 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const WINDOWS_PIPE_RE = /^[\\/]{2}\.[\\/]pipe[\\/]/i;
const PROTECTED_ALOOK_FILE_RE = new RegExp(
  "(?:\\.owner-trust\\.json|\\.owner-journal\\.jsonl|\\.credential\\.json|peer-key-pins[^/\\\\]*\\.json"
    + "|^\\.?e2ee-key[^/\\\\]*\\.json|^\\.?daemon-state\\.json|^\\.?machines\\.json|^\\.?local-bridge\\.token)",
  "i",
);

const normPath = (p: string): string => (CASE_INSENSITIVE_FS ? path.resolve(p).toLowerCase() : path.resolve(p));
const isWithinDir = (target: string, dir: string): boolean =>
  target === dir || target.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`);
const hasAlookControlSegment = (target: string, root: string): boolean =>
  isWithinDir(target, root)
  && target !== root
  && path.relative(root, target).split(path.sep).some((seg) => seg.toLowerCase() === ".alook");
const isAllowedCloneWorkspace = (target: string, dDir: string): boolean => {
  const segs = path.relative(dDir, target).split(path.sep);
  return segs.length >= 4 && Boolean(segs[0]) && segs[1] === "local-clones" && segs[2] === "workspaces";
};
const isAllowedMachineCloneWorkspace = (target: string, mDir: string): boolean => {
  const segs = path.relative(mDir, target).split(path.sep);
  return segs.length >= 3 && segs[0] === "local-clones" && segs[1] === "workspaces" && Boolean(segs[2]);
};

export interface TransferProtectedDirs {
  baseDirs?: readonly string[];
  daemonDirs?: readonly string[];
}

async function resolveRealPathWithAncestors(inputPath: string, opLabel: string): Promise<string> {
  let current = path.resolve(inputPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = await fs.promises.realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code === "ENOENT" || code === "ENOTDIR") && parent !== current) {
        tail.push(path.basename(current));
        current = parent;
        continue;
      }
      throw mapTransferFsError(opLabel, inputPath, err);
    }
  }
}

export async function assertTransferPathAllowed(
  targetPath: string,
  opLabel: string,
  protectedDirs?: TransferProtectedDirs,
): Promise<string> {
  const realTarget = await resolveRealPathWithAncestors(targetPath, opLabel);
  const resolved = normPath(realTarget);
  const envHome = process.env.ALOOK_HOME?.trim();
  const envDataDir = process.env.ALOOK_DATA_DIR?.trim();
  const envProjRoot = process.env.ALOOK_PROJECT_ROOT?.trim();
  const extraBases = (protectedDirs?.baseDirs ?? []).map((d) => d.trim()).filter(Boolean);
  const extraDaemons = (protectedDirs?.daemonDirs ?? []).map((d) => d.trim()).filter(Boolean);
  const alookHomes = [...new Set([path.join(os.homedir(), ".alook"), ...(envHome ? [envHome] : [])])];
  const daemonBases = [
    ...new Set([
      DEFAULT_BASE_DIR,
      ...alookHomes.map((h) => path.join(h, "daemon")),
      ...(envDataDir ? [envDataDir] : []),
      ...(envProjRoot ? [path.join(envProjRoot, "daemon")] : []),
      ...extraBases,
    ]),
  ];
  const rawBridge = process.env[LOCAL_BRIDGE_PATH_ENV]?.trim();
  const nonPipeBridge = rawBridge && !WINDOWS_PIPE_RE.test(rawBridge) ? rawBridge : undefined;
  const rawBridgeTok = process.env.ALOOK_LOCAL_BRIDGE_TOKEN_PATH?.trim();
  const bridgePaths = [
    nonPipeBridge,
    nonPipeBridge ? resolveLocalBridgeTokenPath({ socketPath: nonPipeBridge }) : undefined,
    rawBridgeTok && !WINDOWS_PIPE_RE.test(rawBridgeTok) ? rawBridgeTok : undefined,
  ].filter((v): v is string => Boolean(v));
  const resolveAll = (dirs: string[]): Promise<string[]> =>
    Promise.all(
      [...new Set(dirs)].map(async (d) => normPath(await resolveRealPathWithAncestors(d, opLabel).catch(() => d))),
    );
  const [resolvedHomes, blockedDirs, daemonTopDirs, daemonsDirs, machineDirs] = await Promise.all([
    resolveAll(alookHomes),
    resolveAll([
      ...alookHomes.flatMap((h) => [
        path.join(h, "runtime"),
        path.join(h, "runtime-homes"),
        path.join(h, "accounts"),
        path.join(h, "vouchers"),
        path.join(h, "vouchers-clones"),
      ]),
      ...daemonBases.flatMap((b) => [
        path.join(b, "pii"),
        path.join(b, "local-triggers"),
        path.join(b, "vouchers"),
        path.join(b, "vouchers-clones"),
        path.join(b, "accounts"),
      ]),
      ...bridgePaths,
    ]),
    resolveAll(daemonBases),
    resolveAll(daemonBases.map((b) => daemonsDir(b))),
    resolveAll(extraDaemons),
  ]);
  if (
    blockedDirs.some((dir) => isWithinDir(resolved, dir))
    || daemonsDirs.some((dir) => isWithinDir(resolved, dir) && !isAllowedCloneWorkspace(resolved, dir))
    || machineDirs.some((dir) => isWithinDir(resolved, dir) && !isAllowedMachineCloneWorkspace(resolved, dir))
  ) {
    throw transferError("permission_denied", `${opLabel}: refusing transfer targeting protected Alook directory.`);
  }
  const parent = path.dirname(resolved);
  const targetParentReal = normPath(
    await resolveRealPathWithAncestors(path.dirname(path.resolve(targetPath)), opLabel),
  );
  const allowDirectDir = async (): Promise<boolean> => {
    if (opLabel !== "listDir" && opLabel !== "stat") return false;
    const [lexSt, realSt] = await Promise.all([
      fs.promises.lstat(path.resolve(targetPath)).catch(() => null),
      fs.promises.lstat(realTarget).catch(() => null),
    ]);
    return Boolean(lexSt?.isDirectory() && realSt?.isDirectory());
  };
  if (
    daemonTopDirs.some((dir) => resolved === dir)
    || (daemonTopDirs.some((dir) => parent === dir || targetParentReal === dir) && !(await allowDirectDir()))
  ) {
    throw transferError("permission_denied", `${opLabel}: refusing transfer targeting Alook daemon root.`);
  }
  const dataRoots = [...resolvedHomes, ...daemonTopDirs, ...machineDirs];
  if (
    dataRoots.some(
      (r) =>
        hasAlookControlSegment(resolved, r)
        || (PROTECTED_ALOOK_FILE_RE.test(path.basename(resolved)) && isWithinDir(resolved, r)),
    )
  ) {
    throw transferError("permission_denied", `${opLabel}: refusing transfer targeting protected Alook control file.`);
  }
  return realTarget;
}

export interface RemoteTransferTicket {
  transferId: string;
  uploadToken: string;
  downloadToken: string;
  maxBytes: number;
  expiresAt: string;
}

export interface RemoteBlobKeyMaterial {
  keyBase64: string;
  ivBase64: string;
}

export interface RemoteBlobUploadSpec extends RemoteBlobKeyMaterial {
  transferId: string;
  uploadToken: string;
  maxBytes: number;
}

export interface RemoteBlobDownloadSpec extends RemoteBlobKeyMaterial {
  transferId: string;
  downloadToken: string;
}

export const transferError = (code: string, message: string, hint?: string): Error & { code: string; hint?: string } =>
  Object.assign(new Error(message), { code, ...(hint ? { hint } : {}) });

export const generateTransferKey = (): RemoteBlobKeyMaterial => ({
  keyBase64: randomBytes(32).toString("base64"),
  ivBase64: randomBytes(12).toString("base64"),
});

export const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

export function sanitizeTransferFilename(raw: string | undefined): string | undefined {
  if (!raw || raw.includes("\0")) return undefined;
  const base = path.posix.basename(raw.replace(/\\/g, "/"));
  return base && base !== "." && base !== ".." && !base.includes("\0") ? base : undefined;
}

export function parseBlobSpec(raw: unknown, mode: "upload"): RemoteBlobUploadSpec | null;
export function parseBlobSpec(raw: unknown, mode: "download"): RemoteBlobDownloadSpec | null;
export function parseBlobSpec(raw: unknown, mode: "upload" | "download"): RemoteBlobUploadSpec | RemoteBlobDownloadSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.transferId !== "string" || !REMOTE_TRANSFER_ID_RE.test(r.transferId) || typeof r.keyBase64 !== "string" || !r.keyBase64 || typeof r.ivBase64 !== "string" || !r.ivBase64) return null;
  if (mode === "upload") {
    if (typeof r.uploadToken !== "string" || !r.uploadToken || typeof r.maxBytes !== "number" || !Number.isInteger(r.maxBytes) || r.maxBytes < 1 || r.maxBytes > REMOTE_TRANSFER_MAX_BYTES) return null;
    return { transferId: r.transferId, uploadToken: r.uploadToken, keyBase64: r.keyBase64, ivBase64: r.ivBase64, maxBytes: r.maxBytes };
  }
  return typeof r.downloadToken === "string" && r.downloadToken
    ? { transferId: r.transferId, downloadToken: r.downloadToken, keyBase64: r.keyBase64, ivBase64: r.ivBase64 }
    : null;
}

function decodeKeyIv(keyBase64: string, ivBase64: string, transferId: string): { key: Buffer; iv: Buffer; aad: Buffer } {
  if (!REMOTE_TRANSFER_ID_RE.test(transferId)) throw transferError("invalid_argument", "Invalid transfer ID.");
  const key = Buffer.from(keyBase64, "base64");
  const iv = Buffer.from(ivBase64, "base64");
  if (key.byteLength !== 32 || iv.byteLength !== 12) throw transferError("invalid_argument", "Invalid E2EE transfer key material.");
  return { key, iv, aad: Buffer.from(`${TRANSFER_AAD_PREFIX}${transferId}`, "utf8") };
}

export function encryptTransferBlob(plaintext: Uint8Array, keyBase64: string, ivBase64: string, transferId: string): { ciphertextWithTag: Buffer; sha256: string } {
  const { key, iv, aad } = decodeKeyIv(keyBase64, ivBase64, transferId);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertextWithTag: Buffer.concat([encrypted, cipher.getAuthTag()]), sha256: sha256Hex(plaintext) };
}

export function decryptTransferBlob(ciphertextWithTag: Uint8Array, keyBase64: string, ivBase64: string, transferId: string, expectedSha256?: string): Buffer {
  const { key, iv, aad } = decodeKeyIv(keyBase64, ivBase64, transferId);
  if (ciphertextWithTag.byteLength < REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES) throw transferError("verification_failed", "Encrypted transfer blob is truncated.");
  const splitAt = ciphertextWithTag.byteLength - REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES;
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(ciphertextWithTag.subarray(splitAt));
    plaintext = Buffer.concat([decipher.update(ciphertextWithTag.subarray(0, splitAt)), decipher.final()]);
  } catch {
    throw transferError("verification_failed", "Failed to decrypt or authenticate E2EE transfer blob.");
  }
  if (expectedSha256 !== undefined && (!SHA256_HEX_RE.test(expectedSha256) || !timingSafeEqual(Buffer.from(sha256Hex(plaintext), "hex"), Buffer.from(expectedSha256, "hex")))) {
    throw transferError("verification_failed", "E2EE transfer SHA-256 checksum mismatch.");
  }
  return plaintext;
}

function buildTransferBlobUrl(serverBaseUrl: string, transferId: string): string {
  if (!REMOTE_TRANSFER_ID_RE.test(transferId)) throw transferError("invalid_argument", "Invalid transfer ID.");
  let trimmed = serverBaseUrl.trim();
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (!trimmed) throw transferError("helper_unavailable", "Transfer server URL is not configured.");
  return `${trimmed}/api/community/machines/transfer-blobs/${encodeURIComponent(transferId)}`;
}

async function readErrorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" && body.error ? body.error : `HTTP ${res.status}`;
}

export async function uploadTransferBlob(serverBaseUrl: string, transferId: string, uploadToken: string, ciphertextWithTag: Buffer, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(buildTransferBlobUrl(serverBaseUrl, transferId), {
    method: "PUT",
    headers: { authorization: `Bearer ${uploadToken}`, "content-type": "application/octet-stream", "content-length": String(ciphertextWithTag.byteLength) },
    body: new Uint8Array(ciphertextWithTag.buffer, ciphertextWithTag.byteOffset, ciphertextWithTag.byteLength),
    signal: AbortSignal.timeout(TRANSFER_HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw transferError(res.status === 413 ? "invalid_argument" : "helper_unavailable", `Transfer upload failed (${await readErrorMessage(res)}).`);
  await res.body?.cancel().catch(() => undefined);
}

export async function downloadTransferBlob(serverBaseUrl: string, transferId: string, downloadToken: string, maxCipherBytes = REMOTE_TRANSFER_MAX_CIPHER_BYTES, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  const res = await fetchImpl(buildTransferBlobUrl(serverBaseUrl, transferId), {
    method: "GET",
    headers: { authorization: `Bearer ${downloadToken}` },
    signal: AbortSignal.timeout(TRANSFER_HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw transferError("helper_unavailable", `Transfer download failed (${await readErrorMessage(res)}).`);
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxCipherBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw transferError("verification_failed", "Downloaded transfer blob exceeds size limit.");
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxCipherBytes) throw transferError("verification_failed", "Downloaded transfer blob exceeds size limit.");
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const value of res.body as AsyncIterable<Uint8Array>) {
    total += value.byteLength;
    if (total > maxCipherBytes) throw transferError("verification_failed", "Downloaded transfer blob exceeds size limit.");
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export async function sealAndUploadBlob(serverBaseUrl: string, spec: RemoteBlobUploadSpec, plaintext: Uint8Array, fetchImpl: typeof fetch = fetch): Promise<{ transferId: string; bytes: number; sha256: string }> {
  const { ciphertextWithTag, sha256 } = encryptTransferBlob(plaintext, spec.keyBase64, spec.ivBase64, spec.transferId);
  await uploadTransferBlob(serverBaseUrl, spec.transferId, spec.uploadToken, ciphertextWithTag, fetchImpl);
  return { transferId: spec.transferId, bytes: plaintext.byteLength, sha256 };
}

export async function downloadAndOpenBlob(serverBaseUrl: string, spec: RemoteBlobDownloadSpec, expected: { bytes: number; sha256: string; maxCipherBytes?: number }, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  const cipher = await downloadTransferBlob(serverBaseUrl, spec.transferId, spec.downloadToken, expected.maxCipherBytes ?? REMOTE_TRANSFER_MAX_CIPHER_BYTES, fetchImpl);
  const plaintext = decryptTransferBlob(cipher, spec.keyBase64, spec.ivBase64, spec.transferId, expected.sha256);
  if (plaintext.byteLength !== expected.bytes) throw transferError("verification_failed", "Transferred file size mismatch.");
  return plaintext;
}

export async function deleteTransferBlobBestEffort(serverBaseUrl: string, transferId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    const res = await fetchImpl(buildTransferBlobUrl(serverBaseUrl, transferId), { method: "DELETE", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel().catch(() => undefined);
  } catch {}
}

export function expandTransferPath(raw: unknown, field: string, fallback?: string): string {
  if (raw === undefined && fallback !== undefined) return path.resolve(fallback);
  if (typeof raw !== "string") throw transferError("invalid_argument", `${field} must be a non-empty string.`);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) throw transferError("invalid_argument", `${field} must be a valid non-empty path.`);
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export const mapTransferFsError = (op: string, target: string, err: unknown): Error => {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ELOOP") return transferError("permission_denied", `${op}: refusing to follow symlink: ${target}`);
  return transferError(code === "EACCES" || code === "EPERM" ? "permission_denied" : "invalid_argument", `${op}: cannot access ${target} (${code ?? "error"}).`);
};

export async function readBinaryFileForTransfer(
  sourceRaw: unknown,
  field: string,
  opLabel: string,
  maxBytes = REMOTE_TRANSFER_MAX_BYTES,
  pii?: { proxy: PiiProxy; subjectId?: string; subjectIds?: readonly string[] },
  protectedDirs?: TransferProtectedDirs,
): Promise<{ path: string; bytes: Buffer; sha256: string }> {
  const resolved = expandTransferPath(sourceRaw, field);
  await assertTransferPathAllowed(resolved, opLabel, protectedDirs);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  if (!noFollow) {
    try {
      if ((await fs.promises.lstat(resolved)).isSymbolicLink()) throw transferError("permission_denied", `${opLabel}: refusing to follow symlink: ${resolved}`);
    } catch (err) {
      if ((err as { code?: unknown })?.code === "permission_denied") throw err;
      throw mapTransferFsError(opLabel, resolved, err);
    }
  }
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(resolved, fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw mapTransferFsError(opLabel, resolved, err);
  }
  let bytes: Buffer;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw transferError("invalid_argument", `${opLabel}: path is not a regular file: ${resolved}`);
    if (st.size > maxBytes) throw transferError("invalid_argument", `${opLabel}: file size (${st.size} bytes) exceeds ${maxBytes} byte transfer limit.`);
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, Math.min(chunkBuf.byteLength, maxBytes + 1 - total), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw transferError("invalid_argument", `${opLabel}: file size exceeds ${maxBytes} byte transfer limit.`);
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    bytes = Buffer.concat(chunks, total);
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === "invalid_argument" || code === "permission_denied") throw err;
    throw mapTransferFsError(opLabel, resolved, err);
  } finally {
    await fh.close().catch(() => undefined);
  }
  if (pii) {
    const subjects = pii.subjectIds ?? (pii.subjectId ? [pii.subjectId] : []);
    const attachment = { bytes, filename: path.basename(resolved) };
    for (const subjectId of subjects) {
      await scanAttachmentForPii(pii.proxy, subjectId, attachment);
    }
  }
  return { path: resolved, bytes, sha256: sha256Hex(bytes) };
}

export async function resolveTransferDestination(
  destRaw: unknown,
  field: string,
  opLabel: string,
  opts?: { sourceFilename?: string; mkdirp?: boolean; protectedDirs?: TransferProtectedDirs },
): Promise<{ resolved: string; existingMode?: number }> {
  const safeName = sanitizeTransferFilename(opts?.sourceFilename);
  const checkTarget = async (target: string, allowDirJoin: boolean): Promise<{ resolved: string; existingMode?: number }> => {
    try {
      const st = await fs.promises.lstat(target);
      if (st.isSymbolicLink()) throw transferError("permission_denied", `${opLabel}: refusing to overwrite symlink: ${target}`);
      if (st.isDirectory()) {
        if (allowDirJoin && safeName) return checkTarget(path.join(target, safeName), false);
        throw transferError("invalid_argument", `${opLabel}: target is a directory: ${target}`);
      }
      if (!st.isFile()) throw transferError("invalid_argument", `${opLabel}: target is not a regular file: ${target}`);
      return { resolved: target, existingMode: st.mode & 0o777 };
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code === "permission_denied" || code === "invalid_argument") throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw mapTransferFsError(opLabel, target, err);
      return { resolved: target };
    }
  };
  const checked = await checkTarget(expandTransferPath(destRaw, field), true);
  await assertTransferPathAllowed(checked.resolved, opLabel, opts?.protectedDirs);
  if (!opts?.mkdirp) {
    try {
      if (!(await fs.promises.stat(path.dirname(checked.resolved))).isDirectory()) {
        throw transferError("invalid_argument", `${opLabel}: parent path is not a directory: ${path.dirname(checked.resolved)}`);
      }
    } catch (err) {
      if ((err as { code?: unknown })?.code === "invalid_argument") throw err;
      throw mapTransferFsError(opLabel, path.dirname(checked.resolved), err);
    }
  }
  return checked;
}

export async function atomicWriteBinaryFile(
  destRaw: unknown,
  bytes: Uint8Array,
  field: string,
  opLabel: string,
  opts?: {
    sourceFilename?: string;
    mkdirp?: boolean;
    mode?: number;
    defaultMode?: number;
    protectedDirs?: TransferProtectedDirs;
  },
): Promise<{ path: string; bytesWritten: number }> {
  const { resolved, existingMode } = await resolveTransferDestination(destRaw, field, opLabel, opts);
  if (opts?.mkdirp === true) {
    try {
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
    } catch (err) {
      throw mapTransferFsError(opLabel, path.dirname(resolved), err);
    }
  }
  const mode = opts?.mode ?? existingMode ?? opts?.defaultMode;
  const tmp = `${resolved}.alook-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await fs.promises.writeFile(tmp, bytes, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined && process.platform !== "win32") await fs.promises.chmod(tmp, mode);
    await assertTransferPathAllowed(resolved, opLabel, opts?.protectedDirs);
    await fs.promises.rename(tmp, resolved);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    if ((err as { code?: unknown })?.code === "permission_denied") throw err;
    throw mapTransferFsError(opLabel, resolved, err);
  }
  return { path: resolved, bytesWritten: bytes.byteLength };
}
