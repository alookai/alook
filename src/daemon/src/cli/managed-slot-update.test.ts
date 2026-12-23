import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  commitManagedSlotCurrentPointer,
  prepareManagedSlotReplacement,
  resolveManagedRollbackCommand,
} from "./managed-slot-update.js";
import { managedSlotDir, readManagedCurrentPointer } from "./managed-slot-store.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const keyId = randomBytes(8);
  const pubPacket = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, spki.subarray(spki.length - 32)]);
  return { keyId, privateKey, publicKeyBase64: pubPacket.toString("base64") };
}

function signBytes(data: Uint8Array, trustedComment: string, key: ReturnType<typeof makeTestKeypair>): string {
  const digest = createHash("blake2b512").update(data).digest();
  const sig = sign(null, digest, key.privateKey);
  const packet = Buffer.concat([Buffer.from("ED", "ascii"), key.keyId, sig]);
  const globalSig = sign(null, Buffer.concat([sig, Buffer.from(trustedComment, "utf8")]), key.privateKey);
  return [
    "untrusted comment: test",
    packet.toString("base64"),
    `trusted comment: ${trustedComment}`,
    globalSig.toString("base64"),
    "",
  ].join("\n");
}

function buildMinimalSlotTarGz(version: string): Buffer {
  const entries = [
    { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version, type: "module" }) },
    { name: "dist/cli/index.js", content: "#!/usr/bin/env node\n" },
    { name: "dist/cli/main.js", content: "export async function main() { return 0; }\n" },
  ];
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    chunks.push(header, data);
    const rem = data.byteLength % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

describe("managed-slot update orchestration", () => {
  it("verifies signed manifest, falls back to fallbackUrl on primary failure, stages slot, commits current.json, and resolves offline rollback", async () => {
    const managedRoot = makeTempDir("alook-managed-update-");
    const key = makeTestKeypair();
    const nextVersion = "0.1.125";
    const tarBytes = buildMinimalSlotTarGz(nextVersion);
    const tarSha = createHash("sha256").update(tarBytes).digest("hex");
    const tarSig = signBytes(
      tarBytes,
      `timestamp:1798001000\tfile:alook-daemon-${nextVersion}.tar.gz\tversion:${nextVersion}`,
      key,
    );

    const manifestBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2026-12-23T00:00:00Z",
      daemon: {
        version: nextVersion,
        minSecurityVersion: "0.1.124",
        tag: `daemon-v${nextVersion}`,
        url: `https://releases.alook.ai/daemon/releases/daemon-v${nextVersion}/alook-daemon-${nextVersion}.tar.gz`,
        fallbackUrl: `https://github.com/alookai/alook/releases/download/daemon-v${nextVersion}/alook-daemon-${nextVersion}.tar.gz`,
        sigUrl: `https://releases.alook.ai/daemon/releases/daemon-v${nextVersion}/alook-daemon-${nextVersion}.tar.gz.minisig`,
        fallbackSigUrl: `https://github.com/alookai/alook/releases/download/daemon-v${nextVersion}/alook-daemon-${nextVersion}.tar.gz.minisig`,
        sha256: tarSha,
        sizeBytes: tarBytes.byteLength,
      },
    }, null, 2));
    const manifestSig = signBytes(
      manifestBytes,
      `timestamp:1798001000\tfile:manifest.json\tversion:${nextVersion}\tmin_security_version:0.1.124`,
      key,
    );

    const fetchFn = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url === "https://releases.alook.ai/daemon/manifest.json") return new Response(manifestBytes, { status: 200 });
      if (url === "https://releases.alook.ai/daemon/manifest.json.minisig") return new Response(manifestSig, { status: 200 });
      if (url.startsWith("https://releases.alook.ai/daemon/releases/")) return new Response("cdn down", { status: 503 });
      if (url.endsWith(".tar.gz")) return new Response(tarBytes, { status: 200 });
      if (url.endsWith(".tar.gz.minisig")) return new Response(tarSig, { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const upToDate = await prepareManagedSlotReplacement({
      managedRoot,
      currentVersion: nextVersion,
      channel: "stable",
      publicKeys: [key.publicKeyBase64],
      fetchFn,
    });
    expect(upToDate).toEqual({ status: "up_to_date", version: nextVersion });

    const prepared = await prepareManagedSlotReplacement({
      managedRoot,
      currentVersion: "0.1.124",
      channel: "stable",
      publicKeys: [key.publicKeyBase64],
      fetchFn,
    });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("expected ready");
    expect(fs.existsSync(prepared.cliEntryPath)).toBe(true);

    // Seed prior slot 0.1.124 and commit pointer to 0.1.125.
    const priorCli = path.join(managedSlotDir(managedRoot, "0.1.124"), "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(priorCli), { recursive: true });
    fs.writeFileSync(priorCli, "#!/usr/bin/env node\n");

    await commitManagedSlotCurrentPointer({
      managedRoot,
      nextVersion,
      previousVersion: "0.1.124",
      minSecurityVersion: prepared.minSecurityVersion,
      manifestTimestamp: prepared.manifestTimestamp,
    });

    const pointer = readManagedCurrentPointer(managedRoot);
    expect(pointer).toMatchObject({
      currentSlot: nextVersion,
      previousSlot: "0.1.124",
      minSecurityVersion: "0.1.124",
      highestManifestTimestamp: 1798001000,
    });

    const rollback = resolveManagedRollbackCommand({
      managedRoot,
      priorVersion: "0.1.124",
    });
    expect(rollback.cliEntryPath).toBe(priorCli);
  });
});
