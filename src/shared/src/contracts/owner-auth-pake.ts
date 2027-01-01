/**
 * RFC 9382 SPAKE2 over NIST P-256 + SHA-256 + HKDF-SHA256 + HMAC-SHA256.
 * Zero external dependencies — pure BigInt P-256 point arithmetic + WebCrypto primitives.
 */

const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const A = P - 3n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

// RFC 9382 Section 4 NIST P-256 compressed points M and N:
// M = 02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f
// N = 03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49
const MX = 0x886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12fn;
const NX = 0xd8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49n;

export const OWNER_P256_POINT_RE = /^[A-Za-z0-9_-]{87}$/;
export const OWNER_HMAC_TAG_RE = /^[A-Za-z0-9_-]{43}$/;
export const OWNER_PAIR_CODE_RE = /^\d{6}$/;
export const OWNER_PAIR_SESSION_TTL_MS = 180_000;
export const OWNER_PAIR_CONFIRM_B_DOMAIN = "alook-pair-confirm-b-v1\n";
export const OWNER_PAIR_CONFIRM_A_DOMAIN = "alook-pair-confirm-a-v1\n";

interface Point {
  readonly x: bigint;
  readonly y: bigint;
  readonly inf: boolean;
}

const INF: Point = { x: 0n, y: 0n, inf: true };
const G_POINT: Point = { x: GX, y: GY, inf: false };

const modP = (v: bigint): bigint => {
  const r = v % P;
  return r >= 0n ? r : r + P;
};

const modN = (v: bigint): bigint => {
  const r = v % N;
  return r >= 0n ? r : r + N;
};

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  if (b < 0n) b += mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

const modInvP = (a: bigint): bigint => modPow(modP(a), P - 2n, P);

const curveRhs = (x: bigint): bigint => modP(modP(modP(x * x) * x) + modP(A * x) + B);

function decompressP256(x: bigint, odd: boolean): Point {
  const y = modPow(curveRhs(x), (P + 1n) >> 2n, P);
  const chosenY = (y & 1n) === (odd ? 1n : 0n) ? y : modP(P - y);
  return { x, y: chosenY, inf: false };
}

const M_POINT: Point = decompressP256(MX, false);
const N_POINT: Point = decompressP256(NX, true);

function isOnCurve(x: bigint, y: bigint): boolean {
  if (x < 0n || x >= P || y < 0n || y >= P) return false;
  return modP(y * y) === curveRhs(x);
}

function pointNeg(pt: Point): Point {
  return pt.inf ? INF : { x: pt.x, y: modP(P - pt.y), inf: false };
}

function pointDouble(pt: Point): Point {
  if (pt.inf || pt.y === 0n) return INF;
  const lam = modP(modP(3n * pt.x * pt.x + A) * modInvP(2n * pt.y));
  const x3 = modP(lam * lam - 2n * pt.x);
  const y3 = modP(lam * (pt.x - x3) - pt.y);
  return { x: x3, y: y3, inf: false };
}

function pointAdd(p1: Point, p2: Point): Point {
  if (p1.inf) return p2;
  if (p2.inf) return p1;
  if (p1.x === p2.x) {
    return p1.y === p2.y ? pointDouble(p1) : INF;
  }
  const lam = modP(modP(p2.y - p1.y) * modInvP(p2.x - p1.x));
  const x3 = modP(lam * lam - p1.x - p2.x);
  const y3 = modP(lam * (p1.x - x3) - p1.y);
  return { x: x3, y: y3, inf: false };
}

function pointMul(kInput: bigint, pt: Point): Point {
  const k = modN(kInput);
  if (k === 0n || pt.inf) return INF;
  let r0 = INF;
  let r1 = pt;
  for (let bit = 255; bit >= 0; bit -= 1) {
    if (((k >> BigInt(bit)) & 1n) === 0n) {
      r1 = pointAdd(r0, r1);
      r0 = pointDouble(r0);
    } else {
      r0 = pointAdd(r0, r1);
      r1 = pointDouble(r1);
    }
  }
  return r0;
}

function bytesToBigIntBE(bytes: Uint8Array): bigint {
  let out = 0n;
  for (let i = 0; i < bytes.length; i += 1) {
    out = (out << 8n) | BigInt(bytes[i]!);
  }
  return out;
}

function bigIntToBytes32BE(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = v;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

function encodePoint(pt: Point): Uint8Array {
  if (pt.inf) throw new Error("SPAKE2_INFINITY_POINT");
  const out = new Uint8Array(65);
  out[0] = 0x04;
  out.set(bigIntToBytes32BE(pt.x), 1);
  out.set(bigIntToBytes32BE(pt.y), 33);
  return out;
}

function decodePoint(bytes: Uint8Array): Point {
  if (bytes.byteLength !== 65 || bytes[0] !== 0x04) {
    throw new Error("SPAKE2_INVALID_POINT_ENCODING");
  }
  const x = bytesToBigIntBE(bytes.subarray(1, 33));
  const y = bytesToBigIntBE(bytes.subarray(33, 65));
  if (!isOnCurve(x, y)) throw new Error("SPAKE2_POINT_NOT_ON_CURVE");
  return { x, y, inf: false };
}

function randomNonZeroScalar(): Uint8Array {
  const buf = new Uint8Array(40);
  crypto.getRandomValues(buf);
  const k = (bytesToBigIntBE(buf) % (N - 1n)) + 1n;
  return bigIntToBytes32BE(k);
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  return new Uint8Array(digest);
}

async function hmacSha256Bytes(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new Uint8Array(data));
  return new Uint8Array(sig);
}

async function hkdfSha256(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const effectiveSalt = salt.byteLength > 0 ? new Uint8Array(salt) : new Uint8Array(32);
  const key = await crypto.subtle.importKey("raw", new Uint8Array(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: effectiveSalt, info: new Uint8Array(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function buildTranscript(
  idA: Uint8Array,
  idB: Uint8Array,
  pA: Uint8Array,
  pB: Uint8Array,
  K: Uint8Array,
  wBytes: Uint8Array,
): Uint8Array {
  const items = [idA, idB, pA, pB, K, wBytes];
  let total = items.length * 8;
  for (const item of items) total += item.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let off = 0;
  for (const item of items) {
    view.setUint32(off, item.byteLength, true);
    out.set(item, off + 8);
    off += 8 + item.byteLength;
  }
  return out;
}

interface Spake2KeySchedule {
  readonly KcA: Uint8Array;
  readonly KcB: Uint8Array;
}

async function deriveKeySchedule(
  idA: Uint8Array,
  idB: Uint8Array,
  pA: Uint8Array,
  pB: Uint8Array,
  K: Uint8Array,
  wBytes: Uint8Array,
  aad?: Uint8Array,
): Promise<Spake2KeySchedule> {
  const tt = buildTranscript(idA, idB, pA, pB, K, wBytes);
  const hashTt = await sha256Bytes(tt);
  const Ka = hashTt.subarray(16, 32);
  const prefix = new TextEncoder().encode("ConfirmationKeys");
  const info = aad?.byteLength
    ? (() => {
      const merged = new Uint8Array(prefix.byteLength + aad.byteLength);
      merged.set(prefix);
      merged.set(aad, prefix.byteLength);
      return merged;
    })()
    : prefix;
  const kc = await hkdfSha256(new Uint8Array(0), Ka, info, 32);
  return { KcA: kc.subarray(0, 16), KcB: kc.subarray(16, 32) };
}

/** Derives a uniform non-zero P-256 scalar w (32B big-endian) from a 6-digit pairing code. */
export async function deriveSpake2PasswordScalar(
  code: string,
  requestId: string,
  ownerUserId: string,
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const salt = enc.encode(`alook-spake2-w-v1:${requestId}:${ownerUserId}`);
  const ikm = enc.encode(code);
  const info = enc.encode("alook-spake2-p256-w");
  const okm = await hkdfSha256(salt, ikm, info, 40);
  const w = (bytesToBigIntBE(okm) % (N - 1n)) + 1n;
  return bigIntToBytes32BE(w);
}

/** Builds deterministic RFC 9382 SPAKE2 identities and AAD for Alook device pairing. */
export function buildSpake2PairingContext(input: {
  ownerUserId: string;
  rootKeyId: string;
  requestId: string;
}): { idA: Uint8Array; idB: Uint8Array; aad: Uint8Array } {
  const enc = new TextEncoder();
  return {
    idA: enc.encode(`alook-main:${input.ownerUserId}:${input.rootKeyId}`),
    idB: enc.encode(`alook-device:${input.ownerUserId}:${input.requestId}`),
    aad: enc.encode(`alook-pair-v1:${input.requestId}`),
  };
}

/** Party B (New Device): validates pA, computes pB = y*G + w*N and derives confirmation keys. */
export async function spake2FinishB(input: {
  w: Uint8Array;
  pA: Uint8Array;
  idA: Uint8Array;
  idB: Uint8Array;
  aad?: Uint8Array;
  y?: Uint8Array;
}): Promise<Spake2KeySchedule & { readonly pB: Uint8Array }> {
  const pAPoint = decodePoint(input.pA);
  const y = input.y ? new Uint8Array(input.y) : randomNonZeroScalar();
  const wScalar = modN(bytesToBigIntBE(input.w));
  const yScalar = modN(bytesToBigIntBE(y));
  if (wScalar === 0n || yScalar === 0n) throw new Error("SPAKE2_ZERO_SCALAR");
  const pBPoint = pointAdd(pointMul(yScalar, G_POINT), pointMul(wScalar, N_POINT));
  const pB = encodePoint(pBPoint);
  const kPoint = pointMul(yScalar, pointAdd(pAPoint, pointNeg(pointMul(wScalar, M_POINT))));
  const K = encodePoint(kPoint);
  const keys = await deriveKeySchedule(input.idA, input.idB, input.pA, pB, K, input.w, input.aad);
  return { ...keys, pB };
}

/** Computes HMAC-SHA256 tag encoded as base64url (43 chars) over a domain-separated canonical input. */
export async function computeSpake2TagBase64Url(
  key: Uint8Array,
  signingInput: string,
  toBase64Url: (bytes: Uint8Array) => string,
): Promise<string> {
  const mac = await hmacSha256Bytes(key, new TextEncoder().encode(signingInput));
  return toBase64Url(mac);
}

export const OWNER_QR_SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
export const OWNER_QR_MAC_RE = /^[A-Za-z0-9_-]{43}$/;
const QR_CERT_REQ_MAC_DOMAIN = "alook:qr-cert:req:v1\n";
const QR_CERT_RESP_MAC_DOMAIN = "alook:qr-cert:resp:v1\n";

function qrB64UrlToBytes(value: string): Uint8Array | null {
  if (!OWNER_QR_SECRET_RE.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=";
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function qrBytesToB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function computeQrCertMac(qrSecret: string, domain: string, canonicalPayload: string): Promise<string> {
  const rawSecret = qrB64UrlToBytes(qrSecret);
  if (!rawSecret || rawSecret.byteLength !== 32) throw new Error("OWNER_QR_SECRET_INVALID");
  return computeSpake2TagBase64Url(rawSecret, `${domain}${canonicalPayload}`, qrBytesToB64Url);
}

/** Out-of-band QR secret MAC binding new device's pubKey/label to QR token (Desktop verifies before signing). */
export const computeQrCertReqMac = (
  qrSecret: string,
  fields: { qrToken: string; devicePubKey: string; deviceLabel: string },
): Promise<string> =>
  computeQrCertMac(
    qrSecret,
    QR_CERT_REQ_MAC_DOMAIN,
    JSON.stringify({
      deviceLabel: fields.deviceLabel,
      devicePubKey: fields.devicePubKey,
      qrToken: fields.qrToken,
    }),
  );

/** Out-of-band QR secret MAC mutually authenticating Main Computer root key, ownerUserId, and rev floor. */
export const computeQrCertRespMac = (
  qrSecret: string,
  fields: {
    qrToken: string;
    ownerRootPubKey: string;
    ownerUserId: string;
    devicePubKey: string;
    minRevocationRev: number;
  },
): Promise<string> =>
  computeQrCertMac(
    qrSecret,
    QR_CERT_RESP_MAC_DOMAIN,
    JSON.stringify({
      devicePubKey: fields.devicePubKey,
      minRevocationRev: fields.minRevocationRev,
      ownerRootPubKey: fields.ownerRootPubKey,
      ownerUserId: fields.ownerUserId,
      qrToken: fields.qrToken,
    }),
  );

export function verifyQrCertMac(expected: string, actual: string): boolean {
  if (!OWNER_QR_MAC_RE.test(expected) || !OWNER_QR_MAC_RE.test(actual)) return false;
  const enc = new TextEncoder();
  return constantTimeEqualBytes(enc.encode(expected), enc.encode(actual));
}
