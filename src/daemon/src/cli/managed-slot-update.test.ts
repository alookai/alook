import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commitManagedSlotPointer,
  DAEMON_MINISIGN_PUBLIC_KEYS,
  extractManagedSlotTarGz,
  prepareManagedSlotUpdate,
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

function buildValidSlotTarGz(version: string): Buffer {
  return buildTarGz([
    { name: "package.json", content: JSON.stringify({ name: "@alook/daemon", version }) },
    { name: "dist/cli/index.js", content: `console.log(${JSON.stringify(version)});\n` },
    { name: "dist/assets/quickjs/package.json", content: "{}" },
  ]);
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

  it("never evicts an existing current.lock (returns busy) and enforces cross-daemon freshness on commit/rollback", async () => {
    const root = makeTempDir("lock-rollback");
    const lockPath = path.join(root, "current.lock");
    const foreignLock = JSON.stringify({ pid: 999_999_999, ownerToken: "rust-owner", acquiredAt: "1700000000" });
    fs.writeFileSync(lockPath, foreignLock, { mode: 0o600 });

    // Node must NEVER unlink or rename another process's current.lock; returns clean busy error.
    await expect(withManagedCurrentLock(root, () => "acquired", 80)).rejects.toThrow(/busy/);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(foreignLock);
    fs.unlinkSync(lockPath);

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
    expect(readManagedCurrentPointer(root)).toBeNull();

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
    expect(readManagedCurrentPointer(managedRoot)).toBeNull();
  });
});
