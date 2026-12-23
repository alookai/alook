import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError } from "./contract.js";
import {
  createNdjsonProcessHost,
  defaultCacheDir,
  ensureOwnedPrivateDir,
  isValidExternalPid,
  NdjsonSerializedHostBase,
  resolveNativeAssetPath,
  resolvePrebuiltHelperPath,
  sanitizeChildEnv,
} from "./host-process.js";

const FIXTURE_SCRIPT = `
import { createInterface } from "node:readline";
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  count += 1;
  if (req.op === "echo") {
    process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, count, value: req.value }) + "\\n");
  } else if (req.op === "env") {
    process.stdout.write(JSON.stringify({ env: process.env }) + "\\n");
  } else if (req.op === "delay") {
    await new Promise((r) => setTimeout(r, req.ms));
    process.stdout.write(JSON.stringify({ ok: true, id: req.id, seq: count }) + "\\n");
  } else if (req.op === "crash") {
    process.stderr.write("fatal boom\\n");
    process.exit(2);
  } else if (req.op === "huge") {
    process.stdout.write(JSON.stringify({ data: "x".repeat(req.bytes) }) + "\\n");
  } else if (req.op === "hang") {
    // Intentionally never respond
  }
}
`;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFixtureHost(overrides: Parameters<typeof createNdjsonProcessHost>[0] extends infer O ? Partial<O> : never = {}) {
  return createNdjsonProcessHost({
    command: process.execPath,
    args: ["--input-type=module", "-e", FIXTURE_SCRIPT],
    requestTimeoutMs: 5_000,
    idleTimeoutMs: 60_000,
    ...overrides,
  });
}

describe("NdjsonProcessHost and env/asset helpers", () => {
  it("sanitizes secret and loader-injection env vars without hardcoding product names", () => {
    const cleaned = sanitizeChildEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        APP_MACHINE_KEY: "secret-1",
        app_access_code: "secret-2",
        CUSTOM_PROXY_TOKEN: "secret-3",
        CUSTOM_PROXY_TOKEN_FILE: "/tmp/t",
        MY_PROXY_CONFIG: "/tmp/p",
        SERVICE_API_KEY: "secret-4",
        NODE_OPTIONS: "--require /bad.js",
        LD_PRELOAD: "/bad.so",
        LD_LIBRARY_PATH: "/bad/lib",
        DYLD_INSERT_LIBRARIES: "/bad.dylib",
        DYLD_LIBRARY_PATH: "/bad/dyld",
        DYLD_FRAMEWORK_PATH: "/bad/fw",
        DYLD_FORCE_FLAT_NAMESPACE: "1",
        PYTHONPATH: "/bad/py",
        PYTHONSTARTUP: "/bad/start.py",
        npm_config_package: "pkg@1.0.0",
        EXTRA_PRIVATE: "should-strip",
      },
      {
        redactPatterns: [/^EXTRA_PRIVATE$/],
        overrides: { HELPER_MODE: "1" },
      },
    );
    expect(cleaned).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      HELPER_MODE: "1",
    });
  });

  it("validates external PIDs strictly (> 1 safe integers only)", () => {
    expect(isValidExternalPid(1234)).toBe(true);
    expect(isValidExternalPid(2)).toBe(true);
    expect(isValidExternalPid(1)).toBe(false);
    expect(isValidExternalPid(0)).toBe(false);
    expect(isValidExternalPid(-1)).toBe(false);
    expect(isValidExternalPid(Number.NaN)).toBe(false);
    expect(isValidExternalPid(1.5)).toBe(false);
    expect(isValidExternalPid(undefined)).toBe(false);
  });

  it("resolves native assets from explicit assetsDir first and rejects traversal", () => {
    const dir = mkdtempSync(join(tmpdir(), "computer-driver-assets-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "macos"), { recursive: true });
    const expected = join(dir, "macos", "helper.swift");
    writeFileSync(expected, "// swift\n");

    expect(resolveNativeAssetPath("macos/helper.swift", { assetsDir: dir })).toBe(expected);
    expect(resolvePrebuiltHelperPath("macos/helper.swift", { assetsDir: dir })).toBe(expected);
    const explicitBin = join(dir, "custom-helper");
    writeFileSync(explicitBin, "#!/bin/sh\n");
    expect(resolvePrebuiltHelperPath("macos/helper.swift", { explicitPath: explicitBin, assetsDir: dir })).toBe(explicitBin);
    expect(resolvePrebuiltHelperPath("macos/nonexistent", { assetsDir: dir })).toBeUndefined();
    expect(() => resolveNativeAssetPath("../etc/passwd", { assetsDir: dir })).toThrow(ComputerError);
    expect(() => resolveNativeAssetPath("macos/missing.swift", { assetsDir: dir })).toThrow(ComputerError);
  });

  it("reuses a single persistent child and preserves strict serial ordering", async () => {
    const host = createFixtureHost({
      env: { ...process.env, TEST_SECRET_TOKEN: "top-secret", SAFE_MARKER: "present" },
    });
    try {
      const [first, second, envResp] = await Promise.all([
        host.call<{ op: string; id: string; ms: number }, { id: string; seq: number }>({ op: "delay", id: "first", ms: 40 }),
        host.call<{ op: string; id: string; ms: number }, { id: string; seq: number }>({ op: "delay", id: "second", ms: 5 }),
        host.call<{ op: string }, { env: Record<string, string | undefined> }>({ op: "env" }),
      ]);
      expect(first).toEqual({ ok: true, id: "first", seq: 1 });
      expect(second).toEqual({ ok: true, id: "second", seq: 2 });
      expect(envResp.env.SAFE_MARKER).toBe("present");
      expect(envResp.env.TEST_SECRET_TOKEN).toBeUndefined();
    } finally {
      await host.dispose();
    }
    expect(host.isRunning).toBe(false);
  });

  it("never replays non-replayable mutations after crash, then respawns on next request", async () => {
    const host = createFixtureHost();
    try {
      const initial = await host.call<{ op: string; value: string }, { pid: number }>({ op: "echo", value: "a" });
      await expect(host.call({ op: "crash" }, { replayable: false })).rejects.toMatchObject({
        code: "helper_unavailable",
        details: { committed: "unproven" },
      });
      const recovered = await host.call<{ op: string; value: string }, { pid: number; count: number }>({ op: "echo", value: "b" });
      expect(recovered.pid).not.toBe(initial.pid);
      expect(recovered.count).toBe(1);
    } finally {
      await host.dispose();
    }
  });

  it("enforces request timeout, max buffer cap, and idle shutdown", async () => {
    const host = createFixtureHost({ requestTimeoutMs: 120, maxBufferBytes: 1024, idleTimeoutMs: 120 });
    try {
      await expect(host.call({ op: "hang" })).rejects.toMatchObject({ code: "action_timeout" });
      await expect(host.call({ op: "huge", bytes: 2048 })).rejects.toMatchObject({ code: "helper_unavailable" });

      const alive = await host.call<{ op: string; value: string }, { ok: boolean }>({ op: "echo", value: "idle-check" });
      expect(alive.ok).toBe(true);
      expect(host.isRunning).toBe(true);

      await new Promise((r) => setTimeout(r, 260));
      expect(host.isRunning).toBe(false);
    } finally {
      await host.dispose();
    }
  });

  it("isolates defaultCacheDir by UID, rejects symlink cache dirs, and prevents orphan spawns after dispose()", async () => {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    expect(defaultCacheDir()).toContain(`computer-driver-cache-${uid}`);

    const dir = mkdtempSync(join(tmpdir(), "computer-driver-symlink-"));
    tempDirs.push(dir);
    const realTarget = join(dir, "real");
    const linkPath = join(dir, "link");
    mkdirSync(realTarget);
    symlinkSync(realTarget, linkPath);
    expect(() => ensureOwnedPrivateDir(linkPath)).toThrow(ComputerError);

    const danglingLink = join(dir, "dangling-link");
    symlinkSync(join(dir, "nonexistent-target"), danglingLink);
    expect(() => ensureOwnedPrivateDir(danglingLink)).toThrow(ComputerError);
    try {
      ensureOwnedPrivateDir(danglingLink);
    } catch (err) {
      expect((err as ComputerError).code).toBe("helper_unavailable");
    }

    const host = createFixtureHost({ requestTimeoutMs: 5_000 });
    const first = host.call({ op: "delay", id: "slow", ms: 200 }, { replayable: false });
    const queued = host.call({ op: "echo", value: "must-not-spawn" }, { replayable: false });
    await host.dispose();
    await expect(first).rejects.toMatchObject({ code: "helper_unavailable" });
    await expect(queued).rejects.toMatchObject({ code: "helper_unavailable" });
    expect(host.isRunning).toBe(false);
    await expect(host.call({ op: "echo", value: "after-dispose" })).rejects.toMatchObject({ code: "helper_unavailable" });
    expect(host.isRunning).toBe(false);
  });

  it("handles write errors, disabled idle timers, and replayable retry in NdjsonSerializedHostBase", async () => {
    class FakeWritableHost extends NdjsonSerializedHostBase {
      mode: "cb-err" | "sync-throw" | "retry-once" | "ok" = "cb-err";
      constructor() { super({ requestTimeoutMs: 500, idleTimeoutMs: 0 }); }
      get isRunning(): boolean { return true; }
      protected onIdleTimeout(): void {}
      protected sendSerializedPayload(payload: string, timeoutMs: number, replayable: boolean): Promise<unknown> {
        return this.writeActiveRequest(
          {
            write: (_data, _enc, cb) => {
              if (this.mode === "sync-throw") throw new Error("sync-boom");
              if (this.mode === "cb-err") { cb(new Error("cb-boom")); return; }
              if (this.mode === "retry-once") { this.mode = "ok"; cb(new Error("transient")); return; }
              cb(null);
              this.processNdjsonChunk(Buffer.alloc(0), Buffer.from('{"ok":true}\n'), () => {});
            },
          },
          payload, timeoutMs, replayable, () => {}, (msg) => this.settleActive("reject", new ComputerError("helper_unavailable", msg)),
        );
      }
    }
    const fake = new FakeWritableHost();
    await expect(fake.call({ op: "a" })).rejects.toMatchObject({ code: "helper_unavailable", message: "cb-boom" });
    fake.mode = "sync-throw";
    await expect(fake.call({ op: "b" })).rejects.toMatchObject({ code: "helper_unavailable", message: "sync-boom" });
    fake.mode = "retry-once";
    await expect(fake.call({ op: "c" }, { replayable: true })).resolves.toEqual({ ok: true });
    const retryHost = createFixtureHost({ idleTimeoutMs: 0 });
    try {
      await expect(retryHost.call({ op: "echo", value: "pid" })).resolves.toMatchObject({ ok: true });
      expect(retryHost.pid).toBeGreaterThan(1);
    } finally {
      await retryHost.dispose();
    }
  });
});
