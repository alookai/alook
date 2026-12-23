import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PII_ATTACHMENT_SCAN_TIMEOUT_MS, scanBytesForPii } from "../pii/attachment-filter.js";
import type { PiiProxy } from "../pii/proxy.js";
import {
  REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES,
  REMOTE_TRANSFER_ID_RE,
  REMOTE_TRANSFER_MAX_BYTES,
  REMOTE_TRANSFER_MAX_CIPHER_BYTES,
} from "../server/contract.js";

const TRANSFER_AAD_PREFIX = "alook-transfer-v1:";
const TRANSFER_HTTP_TIMEOUT_MS = 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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

function decodeKeyIv(keyBase64: string, ivBase64: string, transferId: string): { key: Buffer; iv: Buffer; aad: Buffer } {
  if (!REMOTE_TRANSFER_ID_RE.test(transferId)) throw transferError("invalid_argument", "Invalid transfer ID.");
  const key = Buffer.from(keyBase64, "base64");
  const iv = Buffer.from(ivBase64, "base64");
  if (key.byteLength !== 32 || iv.byteLength !== 12) throw transferError("invalid_argument", "Invalid E2EE transfer key material.");
  return { key, iv, aad: Buffer.from(`${TRANSFER_AAD_PREFIX}${transferId}`, "utf8") };
}

export function encryptTransferBlob(
  plaintext: Uint8Array,
  keyBase64: string,
  ivBase64: string,
  transferId: string,
): { ciphertextWithTag: Buffer; sha256: string } {
  const { key, iv, aad } = decodeKeyIv(keyBase64, ivBase64, transferId);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertextWithTag: Buffer.concat([encrypted, cipher.getAuthTag()]), sha256: sha256Hex(plaintext) };
}

export function decryptTransferBlob(
  ciphertextWithTag: Uint8Array,
  keyBase64: string,
  ivBase64: string,
  transferId: string,
  expectedSha256?: string,
): Buffer {
  const { key, iv, aad } = decodeKeyIv(keyBase64, ivBase64, transferId);
  if (ciphertextWithTag.byteLength < REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES) {
    throw transferError("verification_failed", "Encrypted transfer blob is truncated.");
  }
  const splitAt = ciphertextWithTag.byteLength - REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES;
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(ciphertextWithTag.subarray(splitAt));
    plaintext = Buffer.concat([decipher.update(ciphertextWithTag.subarray(0, splitAt)), decipher.final()]);
  } catch {
    throw transferError("verification_failed", "Failed to decrypt or authenticate E2EE transfer blob.");
  }
  if (expectedSha256 !== undefined) {
    if (!SHA256_HEX_RE.test(expectedSha256) || !timingSafeEqual(Buffer.from(sha256Hex(plaintext), "hex"), Buffer.from(expectedSha256, "hex"))) {
      throw transferError("verification_failed", "E2EE transfer SHA-256 checksum mismatch.");
    }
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

export async function uploadTransferBlob(
  serverBaseUrl: string,
  transferId: string,
  uploadToken: string,
  ciphertextWithTag: Buffer,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(buildTransferBlobUrl(serverBaseUrl, transferId), {
    method: "PUT",
    headers: {
      authorization: `Bearer ${uploadToken}`,
      "content-type": "application/octet-stream",
      "content-length": String(ciphertextWithTag.byteLength),
    },
    body: new Uint8Array(ciphertextWithTag.buffer, ciphertextWithTag.byteOffset, ciphertextWithTag.byteLength),
    signal: AbortSignal.timeout(TRANSFER_HTTP_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw transferError(res.status === 413 ? "invalid_argument" : "helper_unavailable", `Transfer upload failed (${await readErrorMessage(res)}).`);
  }
  await res.body?.cancel().catch(() => undefined);
}

export async function downloadTransferBlob(
  serverBaseUrl: string,
  transferId: string,
  downloadToken: string,
  maxCipherBytes = REMOTE_TRANSFER_MAX_CIPHER_BYTES,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const res = await fetchImpl(buildTransferBlobUrl(serverBaseUrl, transferId), {
    method: "GET",
    headers: { authorization: `Bearer ${downloadToken}` },
    signal: AbortSignal.timeout(TRANSFER_HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw transferError("helper_unavailable", `Transfer download failed (${await readErrorMessage(res)}).`);
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxCipherBytes) throw transferError("verification_failed", "Downloaded transfer blob exceeds size limit.");
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxCipherBytes) {
        await reader.cancel().catch(() => undefined);
        throw transferError("verification_failed", "Downloaded transfer blob exceeds size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function deleteTransferBlobBestEffort(
  serverBaseUrl: string,
  transferId: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const res = await fetchImpl(buildTransferBlobUrl(serverBaseUrl, transferId), {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => undefined);
  } catch {}
}

export function expandTransferPath(raw: unknown, field: string): string {
  if (typeof raw !== "string") throw transferError("invalid_argument", `${field} must be a non-empty string.`);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) throw transferError("invalid_argument", `${field} must be a valid non-empty path.`);
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

const mapTransferFsError = (op: string, target: string, err: unknown): Error => {
  const code = (err as NodeJS.ErrnoException).code;
  return transferError(code === "EACCES" || code === "EPERM" ? "permission_denied" : "invalid_argument", `${op}: cannot access ${target} (${code ?? "error"}).`);
};

export async function readBinaryFileForTransfer(
  sourceRaw: unknown,
  field: string,
  opLabel: string,
  maxBytes = REMOTE_TRANSFER_MAX_BYTES,
  pii?: { proxy: PiiProxy; subjectId: string },
): Promise<{ path: string; bytes: Buffer; sha256: string }> {
  const resolved = expandTransferPath(sourceRaw, field);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(resolved);
  } catch (err) {
    throw mapTransferFsError(opLabel, resolved, err);
  }
  if (!st.isFile()) throw transferError("invalid_argument", `${opLabel}: path is not a regular file: ${resolved}`);
  if (st.size > maxBytes) throw transferError("invalid_argument", `${opLabel}: file size (${st.size} bytes) exceeds ${maxBytes} byte transfer limit.`);
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(resolved);
  } catch (err) {
    throw mapTransferFsError(opLabel, resolved, err);
  }
  if (bytes.byteLength > maxBytes) throw transferError("invalid_argument", `${opLabel}: file size (${bytes.byteLength} bytes) exceeds ${maxBytes} byte transfer limit.`);
  if (pii && bytes.byteLength > 0) {
    await scanBytesForPii(pii.proxy, pii.subjectId, bytes, Date.now() + PII_ATTACHMENT_SCAN_TIMEOUT_MS, path.basename(resolved));
  }
  return { path: resolved, bytes, sha256: sha256Hex(bytes) };
}

export async function resolveTransferDestination(
  destRaw: unknown,
  field: string,
  opLabel: string,
  opts?: { sourceFilename?: string; mkdirp?: boolean },
): Promise<{ resolved: string; existingMode?: number }> {
  const checkTarget = async (target: string, allowDirJoin: boolean): Promise<{ resolved: string; existingMode?: number }> => {
    try {
      const st = await fs.promises.lstat(target);
      if (st.isSymbolicLink()) throw transferError("permission_denied", `${opLabel}: refusing to overwrite symlink: ${target}`);
      if (st.isDirectory()) {
        const base = allowDirJoin && opts?.sourceFilename ? path.basename(opts.sourceFilename) : "";
        if (base && base !== "." && base !== "..") return checkTarget(path.join(target, base), false);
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
  opts?: { sourceFilename?: string; mkdirp?: boolean; mode?: number },
): Promise<{ path: string; bytesWritten: number }> {
  const { resolved, existingMode } = await resolveTransferDestination(destRaw, field, opLabel, opts);
  if (opts?.mkdirp === true) {
    try {
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
    } catch (err) {
      throw mapTransferFsError(opLabel, path.dirname(resolved), err);
    }
  }
  const mode = opts?.mode ?? existingMode;
  const tmp = `${resolved}.alook-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await fs.promises.writeFile(tmp, bytes, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined && process.platform !== "win32") await fs.promises.chmod(tmp, mode);
    await fs.promises.rename(tmp, resolved);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw mapTransferFsError(opLabel, resolved, err);
  }
  return { path: resolved, bytesWritten: bytes.byteLength };
}
