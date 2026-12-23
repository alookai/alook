import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractManagedSlotArchive,
  garbageCollectManagedSlots,
  isManagedRollbackAllowed,
  managedCurrentLockPath,
  managedSlotDir,
  readManagedCurrentPointer,
  removeManagedSlotLease,
  withManagedCurrentLock,
  writeManagedCurrentPointer,
  writeManagedSlotLease,
} from "./managed-slot-store.js";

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

function signTarGz(archiveBytes: Uint8Array, version: string, key: ReturnType<typeof makeTestKeypair>): string {
  const trusted = `timestamp:1798000500\tfile:alook-daemon-${version}.tar.gz\tversion:${version}`;
  const digest = createHash("blake2b512").update(archiveBytes).digest();
  const sig = sign(null, digest, key.privateKey);
  const packet = Buffer.concat([Buffer.from("ED", "ascii"), key.keyId, sig]);
  const globalSig = sign(null, Buffer.concat([sig, Buffer.from(trusted, "utf8")]), key.privateKey);
  return [
    "untrusted comment: test",
    packet.toString("base64"),
    `trusted comment: ${trusted}`,
    globalSig.toString("base64"),
    "",
  ].join("\n");
}

function buildTarGz(entries: Array<{ name: string; content?: string | Buffer; typeFlag?: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.content === undefined
      ? Buffer.alloc(0)
      : typeof entry.content === "string"
        ? Buffer.from(entry.content, "utf8")
        : entry.content;
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.typeFlag ?? "0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    chunks.push(header);
    if (data.byteLength > 0) {
      chunks.push(data);
      const rem = data.byteLength % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

describe("managed-slot hardened extraction, lock, pointer & GC", () => {
  it("extracts a verified slot tarball with explicit modes and rejects hostile tar entries fail-closed", () => {
    const root = makeTempDir("alook-slot-store-");
    const key = makeTestKeypair();
    const version = "0.1.120";
    const validTar = buildTarGz([
      { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version, type: "module" }) },
      { name: "dist/cli/index.js", content: "#!/usr/bin/env node\n" },
      { name: "dist/cli/main.js", content: "export async function main() { return 0; }\n" },
    ]);
    const sha256 = createHash("sha256").update(validTar).digest("hex");
    const sig = signTarGz(validTar, version, key);

    const extracted = extractManagedSlotArchive({
      archiveBytes: validTar,
      expectedSha256: sha256,
      signatureText: sig,
      version,
      managedRoot: root,
      publicKeys: [key.publicKeyBase64],
    });
    expect(fs.existsSync(extracted.cliEntryPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(extracted.cliEntryPath).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(extracted.slotDir, "package.json")).mode & 0o777).toBe(0o644);
    }

    const hostileCases: Array<{ label: string; entries: Array<{ name: string; content?: string; typeFlag?: string }> }> = [
      { label: "parent traversal", entries: [{ name: "../escape.js", content: "x" }] },
      { label: "absolute path", entries: [{ name: "/etc/passwd", content: "x" }] },
      { label: "symlink", entries: [{ name: "dist/link", typeFlag: "2" }] },
      { label: "hardlink", entries: [{ name: "dist/hard", typeFlag: "1" }] },
      { label: "fifo", entries: [{ name: "dist/fifo", typeFlag: "6" }] },
      { label: "windows ADS", entries: [{ name: "dist/file.js:stream", content: "x" }] },
      { label: "windows reserved CON", entries: [{ name: "dist/CON.txt", content: "x" }] },
      { label: "case collision", entries: [{ name: "dist/A.js", content: "1" }, { name: "dist/a.js", content: "2" }] },
      { label: "backslash", entries: [{ name: "dist\\evil.js", content: "x" }] },
    ];

    for (const testCase of hostileCases) {
      const badTar = buildTarGz(testCase.entries);
      const badSha = createHash("sha256").update(badTar).digest("hex");
      const badSig = signTarGz(badTar, "0.1.121", key);
      expect(
        () =>
          extractManagedSlotArchive({
            archiveBytes: badTar,
            expectedSha256: badSha,
            signatureText: badSig,
            version: "0.1.121",
            managedRoot: root,
            publicKeys: [key.publicKeyBase64],
          }),
        testCase.label,
      ).toThrow();
      expect(fs.existsSync(managedSlotDir(root, "0.1.121")), testCase.label).toBe(false);
    }
  });

  it("evicts stale current.lock, swaps current.json atomically, checks rollback floor, and runs lease-aware GC", async () => {
    const root = makeTempDir("alook-slot-lock-");
    // Seed stale lock with a dead PID.
    fs.writeFileSync(
      managedCurrentLockPath(root),
      JSON.stringify({ pid: 999_999, ownerToken: "dead", acquiredAt: "2020-01-01T00:00:00Z" }),
    );

    await withManagedCurrentLock(root, () => {
      writeManagedCurrentPointer(root, {
        schemaVersion: 1,
        currentSlot: "0.1.120",
        previousSlot: "0.1.119",
        minSecurityVersion: "0.1.119",
        highestManifestTimestamp: 1798000500,
        updatedAt: "2026-12-23T00:00:00Z",
      });
    });

    expect(fs.existsSync(managedCurrentLockPath(root))).toBe(false);
    const pointer = readManagedCurrentPointer(root);
    expect(pointer?.currentSlot).toBe("0.1.120");

    // Create 4 old slot directories backdated beyond 10-min grace window.
    const oldTime = new Date(Date.now() - 60 * 60_000);
    for (const ver of ["0.1.117", "0.1.118", "0.1.119", "0.1.120"]) {
      const dir = managedSlotDir(root, ver);
      fs.mkdirSync(path.join(dir, "dist", "cli"), { recursive: true });
      fs.writeFileSync(path.join(dir, "dist", "cli", "index.js"), "");
      fs.utimesSync(dir, oldTime, oldTime);
    }

    // Active PID lease protects 0.1.118; dead PID lease does not protect 0.1.117.
    writeManagedSlotLease(root, { pid: 4242, slotId: "0.1.118", startedAt: "2026-12-23T00:00:00Z" });
    writeManagedSlotLease(root, { pid: 4243, slotId: "0.1.117", startedAt: "2026-12-23T00:00:00Z" });

    const gc = garbageCollectManagedSlots(root, {
      isPidAlive: (pid) => pid === 4242,
    });
    expect(gc.removedSlots).toEqual(["0.1.117"]);
    expect(gc.keptSlots.sort()).toEqual(["0.1.118", "0.1.119", "0.1.120"]);
    removeManagedSlotLease(root, 4242);

    // Rollback allowed for 0.1.119 (>= minSecurityVersion 0.1.119), refused for 0.1.118.
    expect(isManagedRollbackAllowed(root, "0.1.119").allowed).toBe(true);
    expect(isManagedRollbackAllowed(root, "0.1.118")).toMatchObject({ allowed: false });
  });
});
