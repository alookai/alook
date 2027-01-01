import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertManagedSlotRollbackAllowed,
  checkManagedSlotUpdateAvailable,
  commitManagedSlotPointer,
  DAEMON_MINISIGN_PUBLIC_KEYS,
  DIR_RENAME_RETRY_DELAYS_MS,
  extractManagedSlotTarGz,
  extractManagedSlotToStaging,
  prepareManagedSlotUpdate,
  publishStagedManagedSlot,
  readManagedCurrentPointer,
  rollbackManagedSlotPointer,
  verifyMinisignBytes,
  withManagedCurrentLock,
} from "./managed-slot-update.js";
import { createDaemonSelfUpdateHandler } from "./daemon-self-update.js";
import { daemonDirById, pidfilePathById } from "./daemon-state.js";

const tempDirs: string[] = [];

function makeTempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `alook-managed-slot-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function generateMinisignKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const keyId = crypto.randomBytes(8);
  // Real Minisign public key raw header is 0x45 0x64 ("Ed"), Base64-prefixed with "RW".
  const pubPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub]);
  const publicKeyB64 = pubPayload.toString("base64");
  if (!publicKeyB64.startsWith("RW")) throw new Error("expected RW Base64 prefix");
  return { publicKeyB64, privateKey, keyId };
}

function signMinisign(
  data: Buffer,
  kp: { privateKey: crypto.KeyObject; keyId: Buffer },
  trustedComment: string,
  alg: "ED" | "Ed" = "ED",
): string {
  const payload = alg === "ED" ? crypto.createHash("blake2b512").update(data).digest() : data;
  const sig = crypto.sign(null, payload, kp.privateKey);
  const line2 = Buffer.concat([Buffer.from(alg, "ascii"), kp.keyId, sig]).toString("base64");
  const globalSig = crypto
    .sign(null, Buffer.concat([sig, Buffer.from(trustedComment, "utf8")]), kp.privateKey)
    .toString("base64");
  return [
    "untrusted comment: test minisign signature",
    line2,
    `trusted comment: ${trustedComment}`,
    globalSig,
  ].join("\n");
}

function buildTarGz(entries: Array<{ name: string; content?: string | Buffer; typeFlag?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data = entry.content ? Buffer.from(entry.content) : Buffer.alloc(0);
    header.write(entry.name, 0, Math.min(100, entry.name.length), "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.typeFlag ?? "0", 156, 1, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function buildValidSlotTarGz(version: string, scriptBody?: string): Buffer {
  return buildTarGz([
    { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version }) },
    { name: "dist/cli/index.js", content: scriptBody ?? `console.log(${JSON.stringify(version)});\n` },
    { name: "dist/assets/quickjs/package.json", content: "{}" },
  ]);
}

function seedManagedCurrentJson(root: string, overrides: Record<string, unknown> = {}): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "current.json"),
    JSON.stringify({
      schemaVersion: 1,
      nodeVersion: "22.24.0",
      currentSlot: "0.1.114",
      minSecurityVersion: "0.1.110",
      highestManifestTimestamp: 1766000000,
      updatedAt: "2026-12-23T00:00:00Z",
      ...overrides,
    }),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("managed-slot-update", () => {
  it("verifies Minisign Ed25519 signatures and rejects tampered data, legacy Ed, or mismatched bindings", () => {
    const kp = generateMinisignKeypair();
    const body = Buffer.from('{"hello":"world"}');
    const comment = "timestamp:1766000000\tfile:manifest.json\tversion:0.1.115\tmin_security_version:0.1.110\thashed";
    const sig = signMinisign(body, kp, comment, "ED");

    const verified = verifyMinisignBytes(body, sig, [kp.publicKeyB64], {
      file: "manifest.json",
      version: "0.1.115",
      minSecurityVersion: "0.1.110",
    });
    expect(verified).toEqual({
      timestamp: 1766000000,
      file: "manifest.json",
      version: "0.1.115",
      minSecurityVersion: "0.1.110",
    });

    expect(() => verifyMinisignBytes(Buffer.from('{"hello":"tampered"}'), sig, [kp.publicKeyB64])).toThrow(/verification failed/);
    const legacySig = signMinisign(body, kp, comment, "Ed");
    expect(() => verifyMinisignBytes(body, legacySig, [kp.publicKeyB64])).toThrow(/prehashed/);
    expect(() => verifyMinisignBytes(body, sig, [kp.publicKeyB64], { file: "other.json" })).toThrow(/file mismatch/);
    expect(() => verifyMinisignBytes(body, sig, [kp.publicKeyB64], { version: "0.1.116" })).toThrow(/version mismatch/);

    // Production embedded key and real Rust daemon_manifest.rs test vectors use raw 0x45 0x64 ("Ed") header ("RW..." Base64).
    const prodDecoded = Buffer.from(DAEMON_MINISIGN_PUBLIC_KEYS[0]!, "base64");
    expect(prodDecoded.length).toBe(42);
    expect([prodDecoded[0], prodDecoded[1]]).toEqual([0x45, 0x64]);
    const rustK1 = "RWQSEhISEhISEtBKsjJ0K7SrOhNovUYV5ObQIkq3GgFrr4UgozLJd4c3";
    const rustSigK1 = "untrusted comment: signature from test key\nRUQSEhISEhISEl5zb6ZB5spyrQUtfAZX/2SE560Z0JSV8nWvnSldWYz3ODen7IUG2NenBb3bb73294TDQBGHdeJDhfEsFBOMswY=\ntrusted comment: timestamp:1798000100\tfile:alook-daemon-0.1.120.tar.gz\tversion:0.1.120\nAn7trrV7dNMr5vKzuEuhbyJxtXLM3RC1dBIMgF9mSsSsvHAqIBz/RYpjUIgE8Gt7TeVF7Run1d8lIDv6Wj22BA==\n";
    expect(verifyMinisignBytes(Buffer.from("alook-managed-slot-test-payload"), rustSigK1, [rustK1], {
      file: "alook-daemon-0.1.120.tar.gz", version: "0.1.120",
    }).timestamp).toBe(1798000100);
  });

  it("extracts valid slot tarballs with private permissions, verifies full integrity on finalDir collision, and rejects traversal/symlinks", () => {
    const root = makeTempDir("extract");
    const tarball = buildValidSlotTarGz("0.1.115");
    const slotDir = extractManagedSlotTarGz(tarball, root, "0.1.115");
    expect(fs.existsSync(path.join(slotDir, "dist/cli/index.js"))).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(slotDir, "package.json")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(slotDir, "dist/cli/index.js")).mode & 0o777).toBe(0o700);
    }

    // Re-extracting an identical already-populated finalDir succeeds when all files match verified staging.
    expect(extractManagedSlotTarGz(tarball, root, "0.1.115")).toBe(slotDir);

    // Partial or corrupted existing finalDir (even if dist/cli/index.js exists) MUST fail rather than silently reuse.
    fs.rmSync(path.join(slotDir, "dist/assets/quickjs/package.json"));
    expect(() => extractManagedSlotTarGz(tarball, root, "0.1.115")).toThrow();

    for (const badEntries of [
      [{ name: "../escape.js", content: "bad" }],
      [{ name: "/etc/passwd", content: "bad" }],
      [{ name: "dist/link", typeFlag: "2" }],
      [{ name: "CON.txt", content: "bad" }],
      [{ name: "package.json", content: "{}" }],
    ]) {
      expect(() => extractManagedSlotTarGz(buildTarGz(badEntries), root, "0.1.116")).toThrow();
    }
  });

  it("preserves fresh/live current.lock, recovers stale dead-PID/corrupt locks with ABA restore, and enforces cross-daemon freshness on commit/rollback", async () => {
    const root = makeTempDir("lock-rollback");
    const lockPath = path.join(root, "current.lock");
    const foreignLock = JSON.stringify({ pid: 999_999_999, ownerToken: "rust-owner", acquiredAt: "1700000000" });
    fs.writeFileSync(lockPath, foreignLock, { mode: 0o600 });

    // Fresh lock (< 15s) must NEVER be evicted even if PID is dead -> returns clean busy error.
    await expect(withManagedCurrentLock(root, () => "acquired", 80)).rejects.toThrow(/busy/);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(foreignLock);

    // Aged lock (>= 15s) with live or unknown (EPERM) PID must NEVER be evicted.
    const agedSec = (Date.now() - 25_000) / 1000;
    fs.utimesSync(lockPath, agedSec, agedSec);
    await expect(withManagedCurrentLock(root, () => "acquired", 80, {
      probePidLiveness: () => "alive",
      pollIntervalMs: 10,
    })).rejects.toThrow(/busy/);
    await expect(withManagedCurrentLock(root, () => "acquired", 80, {
      probePidLiveness: () => "unknown",
      pollIntervalMs: 10,
    })).rejects.toThrow(/busy/);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(foreignLock);

    // Aged dead-PID lock (>= 15s) recovers cleanly after 2 stable polls without ever touching current.evict.lock.
    let acquiredRecord: { acquiredAt?: string } | null = null;
    const recovered = await withManagedCurrentLock(root, () => {
      acquiredRecord = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { acquiredAt?: string };
      return "recovered";
    }, 5_000, {
      probePidLiveness: () => "dead",
      pollIntervalMs: 10,
    });
    expect(recovered).toBe("recovered");
    expect(acquiredRecord!.acquiredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(fs.existsSync(path.join(root, "current.lock"))).toBe(false);
    expect(fs.existsSync(path.join(root, "current.evict.lock"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".current.node-evict.lock"))).toBe(false);

    // Regression: when eviction I/O crosses deadline on the 2nd stable poll, acquire MUST still claim the evicted lock.
    fs.writeFileSync(lockPath, foreignLock, { mode: 0o600 });
    fs.utimesSync(lockPath, agedSec, agedSec);
    let clockMs = Date.now();
    let probeCalls = 0;
    const recoveredAtDeadline = await withManagedCurrentLock(root, () => "evicted-at-deadline", 50, {
      now: () => clockMs,
      sleepFn: async (ms) => { clockMs += ms; },
      probePidLiveness: () => {
        probeCalls += 1;
        // 1st/2nd probes = polls 1 & 2, 3rd probe = inside tryEvictStaleNodeCurrentLock -> advance past deadline.
        if (probeCalls >= 3) clockMs += 500;
        return "dead";
      },
      pollIntervalMs: 10,
    });
    expect(recoveredAtDeadline).toBe("evicted-at-deadline");
    expect(probeCalls).toBeGreaterThanOrEqual(3);
    expect(fs.existsSync(lockPath)).toBe(false);

    // Corrupt lock < 20s is NOT evicted; corrupt lock >= 20s IS recovered.
    fs.writeFileSync(lockPath, "{corrupt", { mode: 0o600 });
    const corruptYoungSec = (Date.now() - 16_000) / 1000;
    fs.utimesSync(lockPath, corruptYoungSec, corruptYoungSec);
    await expect(withManagedCurrentLock(root, () => "acquired", 80, { pollIntervalMs: 10 })).rejects.toThrow(/busy/);
    const corruptOldSec = (Date.now() - 25_000) / 1000;
    fs.utimesSync(lockPath, corruptOldSec, corruptOldSec);
    expect(
      await withManagedCurrentLock(root, () => "corrupt-recovered", 5_000, { pollIntervalMs: 10 }),
    ).toBe("corrupt-recovered");

    // If a concurrent live writer replaces current.lock between polls (or while evict gate is held),
    // Node's 2-poll (dev, ino, mtimeMs, bytes) check detects the replacement and NEVER unlinks the live lock!
    fs.writeFileSync(lockPath, foreignLock, { mode: 0o600 });
    fs.utimesSync(lockPath, agedSec, agedSec);
    const liveRustPayload = JSON.stringify({ pid: process.pid, ownerToken: "live-rust-l2", acquiredAt: new Date().toISOString() });
    let swappedOnce = false;
    await expect(withManagedCurrentLock(root, () => "should-not-acquire", 120, {
      probePidLiveness: (pid) => {
        if (!swappedOnce && pid === 999_999_999) {
          swappedOnce = true;
          const freshTmp = path.join(root, ".race-l2");
          fs.writeFileSync(freshTmp, liveRustPayload, { mode: 0o600 });
          fs.renameSync(freshTmp, lockPath);
          return "dead";
        }
        return pid === 999_999_999 ? "dead" : "alive";
      },
      pollIntervalMs: 10,
    })).rejects.toThrow(/busy/);
    expect(swappedOnce).toBe(true);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(liveRustPayload);
    fs.unlinkSync(lockPath);

    // Transient Windows EPERM/EBUSY on releasing our own current.lock retries and succeeds; persistent EBUSY throws instead of leaving a stuck lock silently.
    let releaseAttempts = 0;
    const sleptRelease: number[] = [];
    expect(await withManagedCurrentLock(root, () => "ok-release-retry", 500, {
      sleepFn: async (ms) => { sleptRelease.push(ms); },
      unlinkSync: (p) => {
        releaseAttempts += 1;
        if (releaseAttempts <= 2) throw Object.assign(new Error("EBUSY"), { code: releaseAttempts === 1 ? "EPERM" : "EBUSY" });
        fs.unlinkSync(p);
      },
    })).toBe("ok-release-retry");
    expect(sleptRelease).toEqual([50, 100]);
    expect(fs.existsSync(lockPath)).toBe(false);

    await expect(withManagedCurrentLock(root, () => "stuck", 500, {
      sleepFn: async () => {},
      unlinkSync: () => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); },
    })).rejects.toThrow(/failed releasing owned current\.lock: EBUSY/);
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);

    const lockResult = await withManagedCurrentLock(root, () => "acquired");
    expect(lockResult).toBe("acquired");
    expect(fs.existsSync(path.join(root, "current.lock"))).toBe(false);

    // Seed slot 0.1.114 and 0.1.115 on disk, then commit N -> N+1 with live running version N = 0.1.114.
    extractManagedSlotTarGz(buildValidSlotTarGz("0.1.114"), root, "0.1.114");
    extractManagedSlotTarGz(buildValidSlotTarGz("0.1.115"), root, "0.1.115");
    fs.writeFileSync(
      path.join(root, "current.json"),
      JSON.stringify({
        schemaVersion: 1,
        nodeVersion: "22.24.0",
        currentSlot: "0.1.114",
        minSecurityVersion: "0.1.110",
        highestManifestTimestamp: 1766000000,
        updatedAt: "2026-12-23T00:00:00Z",
      }),
    );

    const committed = await commitManagedSlotPointer({
      managedRoot: root,
      livePriorVersion: "0.1.114",
      nextVersion: "0.1.115",
      minSecurityVersion: "0.1.112",
      manifestTimestamp: 1766000100,
      publishedAt: "2026-12-24T00:00:00Z",
    });
    expect(committed.pointerChanged).toBe(true);
    expect(committed.pointer.currentSlot).toBe("0.1.115");
    expect(committed.pointer.previousSlot).toBe("0.1.114");
    expect(committed.pointer.highestManifestTimestamp).toBe(1766000100);
    expect(committed.pointer.minSecurityVersion).toBe("0.1.112");

    // Roll back N+1 -> N while preserving highestManifestTimestamp and minSecurityVersion.
    const rolled = await rollbackManagedSlotPointer({
      managedRoot: root,
      failedVersion: "0.1.115",
      livePriorVersion: "0.1.114",
    });
    expect(rolled).not.toBeNull();
    expect(rolled!.currentSlot).toBe("0.1.114");
    expect(rolled!.highestManifestTimestamp).toBe(1766000100);
    expect(rolled!.minSecurityVersion).toBe("0.1.112");

    // Refuse rollback when currentSlot no longer matches failedVersion or prior < minSecurityVersion.
    expect(await rollbackManagedSlotPointer({
      managedRoot: root,
      failedVersion: "0.1.115",
      livePriorVersion: "0.1.114",
    })).toBeNull();

    await commitManagedSlotPointer({
      managedRoot: root,
      livePriorVersion: "0.1.114",
      nextVersion: "0.1.115",
      minSecurityVersion: "0.1.115",
      manifestTimestamp: 1766000200,
      publishedAt: "2026-12-24T01:00:00Z",
    });
    expect(await rollbackManagedSlotPointer({
      managedRoot: root,
      failedVersion: "0.1.115",
      livePriorVersion: "0.1.114",
    })).toBeNull();
  });

  it("runs prepareManagedSlotUpdate end-to-end and enforces timestamp downgrade rejection", async () => {
    const root = makeTempDir("e2e-update");
    seedManagedCurrentJson(root, { currentSlot: "0.1.114", minSecurityVersion: "0.1.110", highestManifestTimestamp: 1766000000 });
    const kp = generateMinisignKeypair();
    const tarball = buildValidSlotTarGz("0.1.116");
    const sha256 = crypto.createHash("sha256").update(tarball).digest("hex");
    const baseUrl = "http://127.0.0.1:45123";
    const manifestObj = {
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2026-12-24T02:00:00Z",
      daemon: {
        version: "0.1.116",
        minSecurityVersion: "0.1.112",
        tag: "daemon-v0.1.116",
        url: `${baseUrl}/daemon/alook-daemon-0.1.116.tar.gz`,
        sigUrl: `${baseUrl}/daemon/alook-daemon-0.1.116.tar.gz.minisig`,
        sha256,
        sizeBytes: tarball.length,
      },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestSig = signMinisign(
      manifestBuf,
      kp,
      "timestamp:1766000500\tfile:manifest.json\tversion:0.1.116\tmin_security_version:0.1.112\thashed",
    );
    const tarballSig = signMinisign(
      tarball,
      kp,
      "timestamp:1766000500\tfile:alook-daemon-0.1.116.tar.gz\tversion:0.1.116\thashed",
    );

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(manifestSig, { status: 200 });
      if (url.endsWith(".tar.gz.minisig")) return new Response(tarballSig, { status: 200 });
      if (url.endsWith(".tar.gz")) return new Response(tarball, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const prepared = await prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
      skipHealthCheck: true,
    });
    expect(prepared.status).toBe("ready");
    expect(prepared.nextVersion).toBe("0.1.116");
    expect(prepared.minSecurityVersion).toBe("0.1.112");
    expect(prepared.manifestTimestamp).toBe(1766000500);
    // prepareManagedSlotUpdate MUST NOT commit current.json before daemon replace owns replacement.
    expect(readManagedCurrentPointer(root)?.currentSlot).toBe("0.1.114");

    // Committing under current.lock advances currentSlot; a stale target cannot overwrite a newer currentSlot.
    const adv = await commitManagedSlotPointer({
      managedRoot: root, livePriorVersion: "0.1.114", nextVersion: "0.1.116",
      minSecurityVersion: "0.1.112", manifestTimestamp: 1766000500, publishedAt: "2026-12-24T02:00:00Z",
    });
    expect(adv.pointerChanged).toBe(true);
    expect(readManagedCurrentPointer(root)?.currentSlot).toBe("0.1.116");
    await expect(commitManagedSlotPointer({
      managedRoot: root, livePriorVersion: "0.1.114", nextVersion: "0.1.115",
      minSecurityVersion: "0.1.112", manifestTimestamp: 1766000501, publishedAt: "2026-12-24T02:01:00Z",
    })).rejects.toThrow(/not newer than currentSlot/);

    // Multi-daemon catch-up: Daemon B running 0.1.114 when currentSlot is already 0.1.116 MUST succeed with pointerChanged=false.
    const catchupPrep = await prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
      skipHealthCheck: true,
    });
    expect(catchupPrep.status).toBe("ready");
    expect(catchupPrep.nextVersion).toBe("0.1.116");
    const catchupCommit = await commitManagedSlotPointer({
      managedRoot: root, livePriorVersion: "0.1.114", nextVersion: "0.1.116",
      minSecurityVersion: "0.1.112", manifestTimestamp: 1766000500, publishedAt: "2026-12-24T02:00:00Z",
    });
    expect(catchupCommit.pointerChanged).toBe(false);
    expect(catchupCommit.pointer.currentSlot).toBe("0.1.116");

    // Already at 0.1.116 -> clean not_newer.
    const same = await prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.116",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
      skipHealthCheck: true,
    });
    expect(same.status).toBe("not_newer");

    // Timestamp downgrade rejected.
    const oldSig = signMinisign(
      manifestBuf,
      kp,
      "timestamp:1766000100\tfile:manifest.json\tversion:0.1.116\tmin_security_version:0.1.112\thashed",
    );
    const oldFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(oldSig, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(
      prepareManagedSlotUpdate({
        managedRoot: root,
        runningVersion: "0.1.114",
        env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
        fetchFn: oldFetch,
        publicKeys: [kp.publicKeyB64],
        skipHealthCheck: true,
      }),
    ).rejects.toThrow(/timestamp downgrade/);
  });

  it("routes managed-slot machine:update through signed slot replace without ever invoking npm", async () => {
    const baseDir = makeTempDir("self-update-base");
    const managedRoot = makeTempDir("self-update-root");
    seedManagedCurrentJson(managedRoot, { currentSlot: "0.1.114", minSecurityVersion: "0.1.110", highestManifestTimestamp: 1766000000 });
    const machineId = "cm_managed01";
    const ownerToken = "tok-managed-1";
    const startedAt = new Date().toISOString();
    fs.mkdirSync(daemonDirById(baseDir, machineId), { recursive: true });
    fs.writeFileSync(
      pidfilePathById(baseDir, machineId),
      JSON.stringify({ pid: process.pid, machineId, startedAt, ownerToken }),
    );

    const kp = generateMinisignKeypair();
    const tarball = buildValidSlotTarGz("0.1.117");
    const sha256 = crypto.createHash("sha256").update(tarball).digest("hex");
    const baseUrl = "http://127.0.0.1:45124";
    const manifestBuf = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2026-12-24T03:00:00Z",
      daemon: {
        version: "0.1.117",
        minSecurityVersion: "0.1.112",
        tag: "daemon-v0.1.117",
        url: `${baseUrl}/daemon/alook-daemon-0.1.117.tar.gz`,
        sigUrl: `${baseUrl}/daemon/alook-daemon-0.1.117.tar.gz.minisig`,
        sha256,
        sizeBytes: tarball.length,
      },
    }));
    const manifestSig = signMinisign(
      manifestBuf,
      kp,
      "timestamp:1766000600\tfile:manifest.json\tversion:0.1.117\tmin_security_version:0.1.112\thashed",
    );
    const tarballSig = signMinisign(
      tarball,
      kp,
      "timestamp:1766000600\tfile:alook-daemon-0.1.117.tar.gz\tversion:0.1.117\thashed",
    );
    const redirectCancel = vi.fn(async () => {});
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(manifestSig, { status: 200 });
      if (url.endsWith(".tar.gz.minisig")) return new Response(tarballSig, { status: 200 });
      if (url.endsWith("/alook-daemon-0.1.117.tar.gz")) {
        return {
          status: 302,
          ok: false,
          headers: new Headers({ location: `${baseUrl}/daemon/redirected-0.1.117.tar.gz` }),
          body: { cancel: redirectCancel },
        } as unknown as Response;
      }
      if (url.endsWith("/redirected-0.1.117.tar.gz")) return new Response(tarball, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const statuses: Array<{ phase: string; code: string }> = [];
    const spawned: Array<{ file: string; args: readonly string[] }> = [];
    const fakeSpawn = vi.fn((file: string, args: readonly string[]) => {
      spawned.push({ file, args });
      return {
        pid: 424242,
        exitCode: null,
        signalCode: null,
        once: vi.fn(),
        unref: vi.fn(),
        kill: vi.fn(),
      } as unknown as ReturnType<typeof import("node:child_process").spawn>;
    });

    const trigger = createDaemonSelfUpdateHandler(
      {
        machineId,
        baseDir,
        pid: process.pid,
        startedAt,
        ownerToken,
        installSource: "managed-slot",
        daemonVersion: "0.1.114",
      },
      {
        spawnProcess: fakeSpawn as unknown as typeof import("node:child_process").spawn,
        npmLaunchEnv: {
          ALOOK_MANAGED_ROOT: managedRoot,
          ALOOK_RELEASE_BASE_URL: baseUrl,
          ALOOK_RELEASE_CHANNEL: "stable",
        },
        managedSlotFetch: mockFetch,
        managedSlotPublicKeys: [kp.publicKeyB64],
        managedSlotSkipHealthCheck: true,
        onStatus: (s) => statuses.push(s),
      },
    );

    trigger();
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(spawned[0]!.file).toBe(process.execPath);
    expect(spawned[0]!.args).toContain("replace");
    expect(spawned[0]!.args.join(" ")).not.toContain("npm");
    expect(statuses).toEqual([{ phase: "started", code: "helper_started" }]);
    expect(redirectCancel).toHaveBeenCalledOnce();
    // current.json must NOT be mutated before daemon replace acquires ownership.
    expect(readManagedCurrentPointer(managedRoot)?.currentSlot).toBe("0.1.114");
  });

  it("probes --version inside staging before publishing, retries Windows Defender EPERM/EBUSY renames, and supports GNU LongName + strict PAX", async () => {
    const root = makeTempDir("staging-probe-retry");
    seedManagedCurrentJson(root, { currentSlot: "0.1.114" });
    const kp = generateMinisignKeypair();

    // 1. Failing --version probe inside staging/ MUST leave slots/<version> untouched and clean up staging/.
    const badTarball = buildValidSlotTarGz("0.1.118", 'console.log("0.1.999");\n');
    const badSha = crypto.createHash("sha256").update(badTarball).digest("hex");
    const baseUrl = "http://127.0.0.1:45129";
    const badManifestBuf = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2026-12-24T04:00:00Z",
      daemon: {
        version: "0.1.118",
        minSecurityVersion: "0.1.112",
        tag: "daemon-v0.1.118",
        url: `${baseUrl}/daemon/alook-daemon-0.1.118.tar.gz`,
        sigUrl: `${baseUrl}/daemon/alook-daemon-0.1.118.tar.gz.minisig`,
        sha256: badSha,
        sizeBytes: badTarball.length,
      },
    }));
    const badManifestSig = signMinisign(badManifestBuf, kp, "timestamp:1766000700\tfile:manifest.json\tversion:0.1.118\tmin_security_version:0.1.112\thashed");
    const badTarballSig = signMinisign(badTarball, kp, "timestamp:1766000700\tfile:alook-daemon-0.1.118.tar.gz\tversion:0.1.118\thashed");
    const badFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(badManifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(badManifestSig, { status: 200 });
      if (url.endsWith(".tar.gz.minisig")) return new Response(badTarballSig, { status: 200 });
      if (url.endsWith(".tar.gz")) return new Response(badTarball, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    await expect(prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: badFetch,
      publicKeys: [kp.publicKeyB64],
      skipHealthCheck: false,
    })).rejects.toThrow(/staged slot version mismatch/);
    expect(fs.existsSync(path.join(root, "slots", "0.1.118"))).toBe(false);
    expect(fs.readdirSync(path.join(root, "staging"))).toEqual([]);

    // 2. Windows Defender EPERM/EBUSY retry backoff matches Rust DIR_RENAME_RETRY_DELAYS_MS schedule.
    const goodTarball = buildValidSlotTarGz("0.1.119");
    const staged = extractManagedSlotToStaging(goodTarball, root, "0.1.119");
    const slept: number[] = [];
    let attempts = 0;
    const published = await publishStagedManagedSlot({
      managedRoot: root,
      version: "0.1.119",
      stageDir: staged.stageDir,
      stagedHashes: staged.stagedHashes,
      platform: "win32",
      sleepFn: async (ms) => { slept.push(ms); },
      renameFn: (src, dst) => {
        attempts += 1;
        if (attempts <= 3) {
          throw Object.assign(new Error("EBUSY"), { code: attempts === 2 ? "EPERM" : "EBUSY" });
        }
        fs.renameSync(src, dst);
      },
    });
    expect(published).toBe(path.join(root, "slots", "0.1.119"));
    expect(slept).toEqual(DIR_RENAME_RETRY_DELAYS_MS.slice(0, 3));

    // 3. GNU LongName ('L') & strict PAX ('x') succeed; invalid PAX/LongName/LongLink/'g' rejected.
    const longRelPath = "dist/assets/quickjs/very-long-subpath-for-gnu-longname-entry-check-1234567890-abcdef.json";
    const paxLine = `path=${longRelPath}\n`;
    const paxRec = `${String(Buffer.byteLength(paxLine, "utf8") + String(Buffer.byteLength(paxLine, "utf8") + 2).length + 1)} ${paxLine}`;
    const gnuTar = buildTarGz([
      { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version: "0.1.120" }) },
      { name: "dist/cli/index.js", content: 'console.log("0.1.120");\n' },
      { name: "dist/assets/quickjs/package.json", content: "{}" },
      { name: "././@LongLink", typeFlag: "L", content: `${longRelPath}\0` },
      { name: "truncated", content: '{"ok":true}' },
    ]);
    const gnuDir = extractManagedSlotTarGz(gnuTar, root, "0.1.120");
    expect(fs.readFileSync(path.join(gnuDir, longRelPath), "utf8")).toBe('{"ok":true}');

    const paxTar = buildTarGz([
      { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version: "0.1.121" }) },
      { name: "dist/cli/index.js", content: 'console.log("0.1.121");\n' },
      { name: "dist/assets/quickjs/package.json", content: "{}" },
      { name: "PaxHeader", typeFlag: "x", content: paxRec },
      { name: "placeholder", content: '{"pax":true}' },
    ]);
    const paxDir = extractManagedSlotTarGz(paxTar, root, "0.1.121");
    expect(fs.readFileSync(path.join(paxDir, longRelPath), "utf8")).toBe('{"pax":true}');

    // Reject embedded NUL in GNU 'L', GNU LongLink 'K', PAX 'g', PAX linkpath, malformed PAX framing, and dangling 'L'.
    for (const badEntries of [
      [{ name: "././@LongLink", typeFlag: "L", content: "dist/a\0b.js\0" }, { name: "x", content: "1" }],
      [{ name: "././@LongLink", typeFlag: "K", content: "target\0" }, { name: "x", content: "1" }],
      [{ name: "pax_global_header", typeFlag: "g", content: "12 path=a\n" }],
      [{ name: "PaxHeader", typeFlag: "x", content: "17 linkpath=/etc\n" }, { name: "x", content: "1" }],
      [{ name: "PaxHeader", typeFlag: "x", content: "999 path=a\n" }, { name: "x", content: "1" }],
      [{ name: "././@LongLink", typeFlag: "L", content: "dist/dangling.js\0" }],
    ]) {
      expect(() => extractManagedSlotTarGz(buildTarGz(badEntries), root, "0.1.122")).toThrow();
    }
  });

  it("strictly validates current.json (lstatSync symlink, fields, minSecurityVersion floor) and fails closed on cur === null or missing nodeVersion", async () => {
    const root = makeTempDir("strict-pointer");
    extractManagedSlotTarGz(buildValidSlotTarGz("0.1.114"), root, "0.1.114");

    // Fail closed when current.json is missing.
    expect(readManagedCurrentPointer(root)).toBeNull();
    expect(() => assertManagedSlotRollbackAllowed(root, "0.1.114")).toThrow(/cannot roll back/);
    await expect(commitManagedSlotPointer({
      managedRoot: root, livePriorVersion: "0.1.114", nextVersion: "0.1.115",
      minSecurityVersion: "0.1.110", manifestTimestamp: 1766000100, publishedAt: "2026-12-24T00:00:00Z",
    })).rejects.toThrow(/missing or lacks nodeVersion/);

    // Fail closed when current.json lacks nodeVersion.
    seedManagedCurrentJson(root, { nodeVersion: undefined });
    expect(() => assertManagedSlotRollbackAllowed(root, "0.1.114")).toThrow(/cannot roll back/);
    await expect(commitManagedSlotPointer({
      managedRoot: root, livePriorVersion: "0.1.114", nextVersion: "0.1.115",
      minSecurityVersion: "0.1.110", manifestTimestamp: 1766000100, publishedAt: "2026-12-24T00:00:00Z",
    })).rejects.toThrow(/missing or lacks nodeVersion/);

    // Reject invalid previousSlot, nodeVersion, negative/float highestManifestTimestamp, empty updatedAt.
    for (const badOverride of [
      { previousSlot: "not-a-semver" },
      { nodeVersion: "not-a-semver" },
      { highestManifestTimestamp: -1 },
      { highestManifestTimestamp: 1.5 },
      { updatedAt: "   " },
    ]) {
      seedManagedCurrentJson(root, badOverride);
      expect(() => readManagedCurrentPointer(root)).toThrow(/invalid current\.json/);
    }

    // Reject minSecurityVersion downgrade on commit.
    seedManagedCurrentJson(root, { minSecurityVersion: "0.1.112" });
    await expect(commitManagedSlotPointer({
      managedRoot: root, livePriorVersion: "0.1.114", nextVersion: "0.1.115",
      minSecurityVersion: "0.1.110", manifestTimestamp: 1766000100, publishedAt: "2026-12-24T00:00:00Z",
    })).rejects.toThrow(/minSecurityVersion downgrade/);

    // Reject symlink current.json on POSIX.
    if (process.platform !== "win32") {
      const external = path.join(makeTempDir("ext-ptr"), "external.json");
      fs.writeFileSync(external, JSON.stringify({
        schemaVersion: 1, nodeVersion: "22.24.0", currentSlot: "0.1.114",
        minSecurityVersion: "0.1.110", highestManifestTimestamp: 1, updatedAt: "2026-12-24T00:00:00Z",
      }));
      fs.unlinkSync(path.join(root, "current.json"));
      fs.symlinkSync(external, path.join(root, "current.json"));
      expect(() => readManagedCurrentPointer(root)).toThrow(/unsafe current\.json/);
    }
  });

  it("falls back to fallbackUrl/fallbackSigUrl on HTTP 200 verification failures while verifying fallback", async () => {
    const kp = generateMinisignKeypair();
    const wrongKp = generateMinisignKeypair();
    const version = "0.1.123";
    const tarball = buildValidSlotTarGz(version);
    const sha256 = crypto.createHash("sha256").update(tarball).digest("hex");
    const tamperedSameSize = Buffer.from(tarball);
    tamperedSameSize[tamperedSameSize.length - 1] ^= 0xff;
    const baseUrl = "http://127.0.0.1:45130";
    const primaryTarUrl = `${baseUrl}/primary/alook-daemon-${version}.tar.gz`;
    const primarySigUrl = `${baseUrl}/primary/alook-daemon-${version}.tar.gz.minisig`;
    const fallbackTarUrl = `${baseUrl}/fallback/alook-daemon-${version}.tar.gz`;
    const fallbackSigUrl = `${baseUrl}/fallback/alook-daemon-${version}.tar.gz.minisig`;
    const makeSignedManifest = (fbUrl: string, fbSigUrl: string) => {
      const buf = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        channel: "stable",
        publishedAt: "2026-12-26T00:00:00Z",
        daemon: {
          version, minSecurityVersion: "0.1.112", tag: `daemon-v${version}`,
          url: primaryTarUrl, fallbackUrl: fbUrl, sigUrl: primarySigUrl, fallbackSigUrl: fbSigUrl,
          sha256, sizeBytes: tarball.length,
        },
      }));
      const sig = signMinisign(
        buf,
        kp,
        `timestamp:1766000900\tfile:manifest.json\tversion:${version}\tmin_security_version:0.1.112\thashed`,
      );
      return { buf, sig };
    };
    const { buf: manifestBuf, sig: manifestSig } = makeSignedManifest(fallbackTarUrl, fallbackSigUrl);
    const tarComment = `timestamp:1766000900\tfile:alook-daemon-${version}.tar.gz\tversion:${version}\thashed`;
    const validTarSig = signMinisign(tarball, kp, tarComment);
    const wrongKeyTarSig = signMinisign(tarball, wrongKp, tarComment);
    const runPrep = (root: string, fetchFn: typeof fetch) => prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn,
      publicKeys: [kp.publicKeyB64],
      skipHealthCheck: true,
    });

    const cases = [
      { name: "size mismatch", primaryTar: tarball.subarray(0, tarball.length - 4), primarySig: validTarSig },
      { name: "sha256 mismatch", primaryTar: tamperedSameSize, primarySig: validTarSig },
      { name: "minisign mismatch", primaryTar: tarball, primarySig: wrongKeyTarSig },
    ];
    for (const tc of cases) {
      const root = makeTempDir(`fallback-${tc.name.replace(/\s+/g, "-")}`);
      seedManagedCurrentJson(root, { currentSlot: "0.1.114" });
      const seen: string[] = [];
      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
        if (url.endsWith("/manifest.json.minisig")) return new Response(manifestSig, { status: 200 });
        if (url === primarySigUrl) return new Response(tc.primarySig, { status: 200 });
        if (url === primaryTarUrl) return new Response(tc.primaryTar, { status: 200 });
        if (url === fallbackSigUrl) return new Response(validTarSig, { status: 200 });
        if (url === fallbackTarUrl) return new Response(tarball, { status: 200 });
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const prepared = await runPrep(root, mockFetch);
      expect(prepared.status, tc.name).toBe("ready");
      expect(prepared.nextVersion, tc.name).toBe(version);
      expect(seen, tc.name).toContain(fallbackTarUrl);
      expect(seen, tc.name).toContain(fallbackSigUrl);
    }

    // Fallback itself MUST fail closed when its signature/bytes fail verification.
    const failRoot = makeTempDir("fallback-both-bad");
    seedManagedCurrentJson(failRoot, { currentSlot: "0.1.114" });
    const bothBadFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(manifestSig, { status: 200 });
      if (url === primarySigUrl || url === fallbackSigUrl) return new Response(wrongKeyTarSig, { status: 200 });
      if (url === primaryTarUrl || url === fallbackTarUrl) return new Response(tarball, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(runPrep(failRoot, bothBadFetch)).rejects.toThrow(/Minisign signature verification failed/);

    // Identical fallbackUrl/fallbackSigUrl must NOT fetch primary a second time.
    const sameRoot = makeTempDir("fallback-same-url");
    seedManagedCurrentJson(sameRoot, { currentSlot: "0.1.114" });
    const sameManifest = makeSignedManifest(primaryTarUrl, primarySigUrl);
    let tarFetches = 0;
    const sameFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(sameManifest.buf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(sameManifest.sig, { status: 200 });
      if (url === primarySigUrl) return new Response(validTarSig, { status: 200 });
      if (url === primaryTarUrl) { tarFetches += 1; return new Response(tamperedSameSize, { status: 200 }); }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(runPrep(sameRoot, sameFetch)).rejects.toThrow(/tarball SHA-256 mismatch/);
    expect(tarFetches).toBe(1);
  });

  it("tags slot_health_failed and downgrade_rejected on health check and security floor violations", async () => {
    const kp = generateMinisignKeypair();
    const version = "0.1.116";
    const baseUrl = "https://releases.alook.ai";
    const tarUrl = `${baseUrl}/daemon/v${version}/alook-daemon-${version}.tar.gz`;
    const sigUrl = `${tarUrl}.minisig`;
    const tarball = buildTarGz([
      { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version }) },
      { name: "dist/cli/index.js", content: "console.log('0.1.999');\n" },
      { name: "dist/assets/quickjs/package.json", content: "{}" },
    ]);
    const sha256 = crypto.createHash("sha256").update(tarball).digest("hex");
    const manifestObj = {
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2026-12-30T00:00:00.000Z",
      daemon: {
        version,
        minSecurityVersion: "0.1.112",
        tag: `daemon-v${version}`,
        url: tarUrl,
        sigUrl,
        sha256,
        sizeBytes: tarball.length,
      },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestSig = signMinisign(
      manifestBuf,
      kp,
      `timestamp:1766000900\tfile:manifest.json\tversion:${version}\tmin_security_version:0.1.112\thashed`,
    );
    const tarSig = signMinisign(
      tarball,
      kp,
      `timestamp:1766000900\tfile:alook-daemon-${version}.tar.gz\tversion:${version}\thashed`,
    );
    const root = makeTempDir("health-fail");
    seedManagedCurrentJson(root, { currentSlot: "0.1.114", minSecurityVersion: "0.1.112" });
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(manifestSig, { status: 200 });
      if (url === sigUrl) return new Response(tarSig, { status: 200 });
      if (url === tarUrl) return new Response(tarball, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    await expect(prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
    })).rejects.toMatchObject({ code: "slot_health_failed" });

    // Non-zero exit from health check binary also tags slot_health_failed
    await expect(prepareManagedSlotUpdate({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
      nodePath: "/nonexistent-node-binary-for-health-test",
    })).rejects.toMatchObject({ code: "slot_health_failed" });

    // minSecurityVersion downgrade in prepareManagedSlotUpdate + commitManagedSlotPointer
    const downRoot = makeTempDir("sec-downgrade");
    seedManagedCurrentJson(downRoot, { currentSlot: "0.1.114", minSecurityVersion: "0.1.114" });
    await expect(prepareManagedSlotUpdate({
      managedRoot: downRoot,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
      skipHealthCheck: true,
    })).rejects.toMatchObject({ code: "downgrade_rejected" });

    await expect(commitManagedSlotPointer({
      managedRoot: downRoot,
      livePriorVersion: "0.1.114",
      nextVersion: "0.1.115",
      minSecurityVersion: "0.1.112",
      manifestTimestamp: 1766000900,
      publishedAt: "2026-12-30T00:00:00.000Z",
    })).rejects.toMatchObject({ code: "downgrade_rejected" });
    await expect(commitManagedSlotPointer({
      managedRoot: downRoot,
      livePriorVersion: "0.1.114",
      nextVersion: "0.1.113",
      minSecurityVersion: "0.1.114",
      manifestTimestamp: 1766000900,
      publishedAt: "2026-12-30T00:00:00.000Z",
    })).rejects.toMatchObject({ code: "downgrade_rejected" });
  });

  it("checkManagedSlotUpdateAvailable verifies signed manifest without downloading the tarball", async () => {
    const kp = generateMinisignKeypair();
    const version = "0.1.130";
    const baseUrl = "https://releases.alook.ai";
    const tarUrl = `${baseUrl}/daemon/v${version}/alook-daemon-${version}.tar.gz`;
    const manifestObj = {
      schemaVersion: 1,
      channel: "stable",
      publishedAt: "2027-01-01T00:00:00.000Z",
      daemon: {
        version,
        minSecurityVersion: "0.1.112",
        tag: `daemon-v${version}`,
        url: tarUrl,
        sigUrl: `${tarUrl}.minisig`,
        sha256: "a".repeat(64),
        sizeBytes: 1024,
      },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestSig = signMinisign(
      manifestBuf,
      kp,
      `timestamp:1766001000\tfile:manifest.json\tversion:${version}\tmin_security_version:0.1.112\thashed`,
    );
    const root = makeTempDir("manifest-precheck");
    seedManagedCurrentJson(root, { currentSlot: "0.1.114", minSecurityVersion: "0.1.112" });
    const fetchedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.endsWith("/manifest.json")) return new Response(manifestBuf, { status: 200 });
      if (url.endsWith("/manifest.json.minisig")) return new Response(manifestSig, { status: 200 });
      throw new Error(`unexpected tarball download: ${url}`);
    }) as unknown as typeof fetch;

    const available = await checkManagedSlotUpdateAvailable({
      managedRoot: root,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
    });
    expect(available).toEqual({
      status: "available",
      nextVersion: version,
      minSecurityVersion: "0.1.112",
      manifestTimestamp: 1766001000,
      publishedAt: "2027-01-01T00:00:00.000Z",
      managedRoot: root,
    });
    expect(fetchedUrls.every((u) => !u.endsWith(".tar.gz"))).toBe(true);

    const upToDate = await checkManagedSlotUpdateAvailable({
      managedRoot: root,
      runningVersion: version,
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
    });
    expect(upToDate).toEqual({ status: "not_newer", managedRoot: root });

    // Fail closed when current.json is absent.
    const emptyRoot = makeTempDir("manifest-precheck-empty");
    await expect(checkManagedSlotUpdateAvailable({
      managedRoot: emptyRoot,
      runningVersion: "0.1.114",
      env: { ALOOK_RELEASE_BASE_URL: baseUrl, ALOOK_RELEASE_CHANNEL: "stable" },
      fetchFn: mockFetch,
      publicKeys: [kp.publicKeyB64],
    })).rejects.toThrow(/missing or lacks nodeVersion/);
  });
});
