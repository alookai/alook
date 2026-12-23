import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DAEMON_MINISIGN_PUBLIC_KEYS,
  compareManagedSemver,
  parseMinisignPublicKey,
  parseMinisignSignature,
  verifyMinisignBytes,
  verifySignedDaemonManifest,
} from "./managed-slot-verify.js";

function createTestMinisignKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const keyId = randomBytes(8);
  const pubPacket = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub]);
  return {
    keyId,
    privateKey,
    publicKeyBase64: pubPacket.toString("base64"),
  };
}

function signTestMinisign(options: {
  data: Uint8Array;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  keyId: Buffer;
  trustedComment: string;
  algorithm?: "ED" | "Ed";
}): string {
  const alg = options.algorithm ?? "ED";
  const payload = alg === "ED"
    ? createHash("blake2b512").update(options.data).digest()
    : Buffer.from(options.data);
  const sig = sign(null, payload, options.privateKey);
  const packet = Buffer.concat([Buffer.from(alg, "ascii"), options.keyId, sig]);
  const globalSig = sign(
    null,
    Buffer.concat([sig, Buffer.from(options.trustedComment, "utf8")]),
    options.privateKey,
  );
  return [
    "untrusted comment: signature from test key",
    packet.toString("base64"),
    `trusted comment: ${options.trustedComment}`,
    globalSig.toString("base64"),
    "",
  ].join("\n");
}

describe("managed-slot Minisign verification", () => {
  it("decodes the embedded raw 42-byte daemon public key cleanly", () => {
    const parsed = parseMinisignPublicKey(DAEMON_MINISIGN_PUBLIC_KEYS[0]);
    expect(parsed.keyId.toString("hex")).toBe("fc9b7deb9506c92e");
  });

  it("verifies prehashed ED signatures, supports key rotation arrays, and rejects legacy Ed or tampered inputs", () => {
    const key1 = createTestMinisignKeypair();
    const key2 = createTestMinisignKeypair();
    const data = Buffer.from("alook-daemon-tarball-payload");
    const sigText = signTestMinisign({
      data,
      privateKey: key2.privateKey,
      keyId: key2.keyId,
      trustedComment: "timestamp:1798000000\tfile:alook-daemon-0.1.120.tar.gz\tversion:0.1.120",
    });

    // Key rotation: key2 accepted when paired with key1.
    const verified = verifyMinisignBytes({
      data,
      signatureText: sigText,
      publicKeys: [key1.publicKeyBase64, key2.publicKeyBase64],
      expectedFile: "alook-daemon-0.1.120.tar.gz",
      expectedVersion: "0.1.120",
    });
    expect(verified.timestamp).toBe(1798000000);
    expect(verified.version).toBe("0.1.120");

    // Wrong key set rejected.
    expect(() =>
      verifyMinisignBytes({ data, signatureText: sigText, publicKeys: [key1.publicKeyBase64] }),
    ).toThrow(/key ID does not match/i);

    // Tampered file byte rejected.
    const tampered = Buffer.from(data);
    tampered[0] ^= 0xff;
    expect(() =>
      verifyMinisignBytes({ data: tampered, signatureText: sigText, publicKeys: [key2.publicKeyBase64] }),
    ).toThrow(/Invalid Minisign file signature/i);

    // Tampered trusted comment rejected.
    const badCommentSig = sigText.replace("version:0.1.120", "version:0.1.121");
    expect(() =>
      verifyMinisignBytes({ data, signatureText: badCommentSig, publicKeys: [key2.publicKeyBase64] }),
    ).toThrow(/global signature/i);

    // Legacy non-prehashed Ed signature rejected fail-closed.
    const legacySig = signTestMinisign({
      data,
      privateKey: key2.privateKey,
      keyId: key2.keyId,
      trustedComment: "timestamp:1798000000\tfile:alook-daemon-0.1.120.tar.gz\tversion:0.1.120",
      algorithm: "Ed",
    });
    expect(() => parseMinisignSignature(legacySig)).toThrow(/Legacy non-prehashed/i);
  });

  it("verifies signed channel manifests and rejects timestamp and minSecurityVersion downgrades", () => {
    const key = createTestMinisignKeypair();
    const manifestObj = {
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2026-12-23T00:00:00Z",
      daemon: {
        version: "0.1.120",
        minSecurityVersion: "0.1.118",
        tag: "daemon-v0.1.120",
        url: "https://releases.alook.ai/daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz",
        sigUrl: "https://releases.alook.ai/daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz.minisig",
        sha256: "a".repeat(64),
        sizeBytes: 1024,
      },
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2));
    const sigText = signTestMinisign({
      data: manifestBytes,
      privateKey: key.privateKey,
      keyId: key.keyId,
      trustedComment: "timestamp:1798000100\tfile:manifest.json\tversion:0.1.120\tmin_security_version:0.1.118",
    });

    const verified = verifySignedDaemonManifest({
      manifestBytes,
      signatureText: sigText,
      channel: "stable",
      publicKeys: [key.publicKeyBase64],
      minAllowedTimestamp: 1798000050,
      minAllowedSecurityVersion: "0.1.115",
    });
    expect(verified.manifest.daemon.version).toBe("0.1.120");
    expect(compareManagedSemver("0.1.120", "0.1.120-rc.1")).toBeGreaterThan(0);

    // Timestamp downgrade rejected.
    expect(() =>
      verifySignedDaemonManifest({
        manifestBytes,
        signatureText: sigText,
        channel: "stable",
        publicKeys: [key.publicKeyBase64],
        minAllowedTimestamp: 1798000200,
      }),
    ).toThrow(/timestamp downgrade/i);

    // Security floor downgrade rejected.
    expect(() =>
      verifySignedDaemonManifest({
        manifestBytes,
        signatureText: sigText,
        channel: "stable",
        publicKeys: [key.publicKeyBase64],
        minAllowedSecurityVersion: "0.1.121",
      }),
    ).toThrow(/security floor/i);

    // Optional trailing Minisign "hashed" flag in trusted comment is accepted.
    const hashedFlagSig = signTestMinisign({
      data: manifestBytes,
      privateKey: key.privateKey,
      keyId: key.keyId,
      trustedComment: "timestamp:1798000101\tfile:manifest.json\tversion:0.1.120\tmin_security_version:0.1.118\thashed",
    });
    const verifiedHashed = verifySignedDaemonManifest({
      manifestBytes,
      signatureText: hashedFlagSig,
      channel: "stable",
      publicKeys: [key.publicKeyBase64],
    });
    expect(verifiedHashed.signature.timestamp).toBe(1798000101);
  });
});
