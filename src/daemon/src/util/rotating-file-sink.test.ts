import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  constants,
  fchmodSync,
  mkdtempSync,
  mkdirSync,
  readSync,
  renameSync,
  rmSync,
  existsSync,
  statSync,
  symlinkSync,
  truncateSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRotatingFileSink } from "./rotating-file-sink";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    constants: { ...actual.constants },
    chmodSync: vi.fn(actual.chmodSync),
    fchmodSync: vi.fn(actual.fchmodSync),
  };
});

function mockChmodFailureOnce(message: string): void {
  const target = process.platform === "win32" ? chmodSync : fchmodSync;
  vi.mocked(target).mockImplementationOnce(() => {
    throw new Error(message);
  });
}

/**
 * Windows cannot express POSIX 0600 via Node's mode bits (stat typically
 * reports 0666 after chmod). On win32, prove we invoked chmodSync with the
 * requested mode; on POSIX, assert the on-disk mode stuck.
 */
function expectSecureMode(path: string, mode: number): void {
  if (process.platform === "win32") {
    expect(vi.mocked(chmodSync)).toHaveBeenCalledWith(path, mode);
    return;
  }
  expect(statSync(path).mode & 0o777).toBe(mode);
}

describe("createRotatingFileSink (batch E1 — bounded default trace backing)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fsm-sink-"));
    vi.mocked(chmodSync).mockClear();
    vi.mocked(fchmodSync).mockClear();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("caps total on-disk bytes across many writes (~2×maxBytes, active + one rotated)", () => {
    const path = join(dir, "trace.jsonl");
    const maxBytes = 1000;
    const sink = createRotatingFileSink(path, maxBytes);
    const line = "x".repeat(499);
    for (let i = 0; i < 20; i++) sink.write(line);

    const active = existsSync(path) ? statSync(path).size : 0;
    const rotated = existsSync(`${path}.1`) ? statSync(`${path}.1`).size : 0;
    // Total bounded by ~2×maxBytes + one line's slack (a write can push the
    // active file slightly past maxBytes before the NEXT write rotates it).
    expect(active + rotated).toBeLessThanOrEqual(2 * maxBytes + line.length + 1);
    // And it kept SOMETHING (didn't just delete everything).
    expect(active + rotated).toBeGreaterThan(0);
  });

  it("retains the most-recent lines after rotation (last wedge stays readable)", () => {
    const path = join(dir, "trace.jsonl");
    const sink = createRotatingFileSink(path, 500);
    for (let i = 0; i < 200; i++) sink.write(`line-${i}`);
    // The active file's last line should be the most recent write.
    const activeContent = readFileSync(path, "utf8").trim().split("\n");
    expect(activeContent[activeContent.length - 1]).toBe("line-199");
  });

  it("maxBytes <= 0 disables rotation (unbounded single file)", () => {
    const path = join(dir, "trace.jsonl");
    const sink = createRotatingFileSink(path, 0);
    for (let i = 0; i < 200; i++) sink.write("x".repeat(99));
    expect(existsSync(`${path}.1`)).toBe(false); // never rotated
    expect(statSync(path).size).toBeGreaterThan(10_000); // all of it in one file
  });

  it("never throws when the target directory does not exist (best-effort)", () => {
    const sink = createRotatingFileSink(join(dir, "nope", "trace.jsonl"), 1000);
    expect(() => sink.write("line")).not.toThrow();
  });

  it("keeps secure mode on both active and rotated generations", () => {
    const path = join(dir, "runtime-raw-events-a1.jsonl");
    const rotatedPath = `${path}.1`;
    const sink = createRotatingFileSink(path, 20, { mode: 0o600 });
    sink.write("a".repeat(20));
    sink.write("latest");

    expect(readFileSync(path, "utf8")).toBe("latest\n");
    expect(readFileSync(rotatedPath, "utf8")).toBe(`${"a".repeat(20)}\n`);
    expectSecureMode(path, 0o600);
    // Rotated `.1` keeps the prior active's mode on POSIX; Windows mode bits
    // are not meaningful after rename, so only assert the active path there.
    if (process.platform !== "win32") {
      expectSecureMode(rotatedPath, 0o600);
    }
  });

  it("secures a pre-existing broad active file before appending", () => {
    const path = join(dir, "runtime-raw-events-a1.jsonl");
    writeFileSync(path, "old\n");
    chmodSync(path, 0o644);
    vi.mocked(chmodSync).mockClear();
    const sink = createRotatingFileSink(path, 100, { mode: 0o600 });

    sink.write("new");

    expectSecureMode(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe("old\nnew\n");
  });

  it("secures pre-existing broad active and rotated generations before appending", () => {
    const path = join(dir, "daemon.log");
    const rotatedPath = `${path}.1`;
    writeFileSync(path, "active-old\n");
    writeFileSync(rotatedPath, "rotated-old\n");
    chmodSync(path, 0o644);
    chmodSync(rotatedPath, 0o644);
    vi.mocked(chmodSync).mockClear();
    const sink = createRotatingFileSink(path, 100, { mode: 0o600, hardMaxBytes: true });

    sink.write("new");

    expectSecureMode(path, 0o600);
    expectSecureMode(rotatedPath, 0o600);
    expect(readFileSync(path, "utf8")).toBe("active-old\nnew\n");
    expect(readFileSync(rotatedPath, "utf8")).toBe("rotated-old\n");
  });

  it("drops a secure-mode write when chmod fails", () => {
    const path = join(dir, "runtime-raw-events-a1.jsonl");
    writeFileSync(path, "old\n");
    const failures: Array<{ operation: string; error: unknown }> = [];
    mockChmodFailureOnce("chmod failed");
    const sink = createRotatingFileSink(path, 100, {
      mode: 0o600,
      onError: (info) => failures.push(info),
    });

    sink.write("secret");

    expect(readFileSync(path, "utf8")).toBe("old\n");
    expect(failures.map(({ operation }) => operation)).toEqual(["chmod"]);
  });

  it("fails closed when a pre-existing rotated generation cannot be secured", () => {
    const path = join(dir, "daemon.log");
    const rotatedPath = `${path}.1`;
    writeFileSync(path, "active\n");
    writeFileSync(rotatedPath, "rotated\n");
    const failures: Array<{ operation: string; error: unknown }> = [];
    mockChmodFailureOnce("rotated chmod failed");
    const sink = createRotatingFileSink(path, 100, {
      mode: 0o600,
      hardMaxBytes: true,
      onError: (info) => failures.push(info),
    });

    sink.write("secret");

    expect(readFileSync(path, "utf8")).toBe("active\n");
    expect(readFileSync(rotatedPath, "utf8")).toBe("rotated\n");
    expect(failures.map(({ operation }) => operation)).toEqual(["chmod"]);
  });

  it("omits a snapshot generation that cannot be secured", () => {
    const path = join(dir, "daemon.log");
    const rotatedPath = `${path}.1`;
    writeFileSync(path, "active\n");
    writeFileSync(rotatedPath, "rotated\n");
    const failures: Array<{ operation: string; error: unknown }> = [];
    mockChmodFailureOnce("rotated chmod failed");
    const sink = createRotatingFileSink(path, 100, {
      mode: 0o600,
      onError: (info) => failures.push(info),
    });

    const snapshot = sink.openSnapshot();

    expect(snapshot.files.map((file) => file.path)).toEqual([path]);
    expect(failures.map(({ operation }) => operation)).toEqual(["chmod"]);
    snapshot.close();
  });

  it("reports a write failure without throwing", () => {
    const failures: Array<{ operation: string; error: unknown }> = [];
    const sink = createRotatingFileSink(join(dir, "nope", "trace.jsonl"), 1000, {
      mode: 0o600,
      onError: (info) => failures.push(info),
    });

    expect(() => sink.write("line")).not.toThrow();
    expect(failures).toHaveLength(1);
    expect(failures[0]?.operation).toBe("append");
  });

  it("reports a rotation failure and continues writing", () => {
    const failures: Array<{ operation: string; error: unknown }> = [];
    const path = join(dir, "trace.jsonl");
    const sink = createRotatingFileSink(path, 20, {
      onError: (info) => failures.push(info),
    });
    sink.write("a".repeat(20));
    mkdirSync(`${path}.1`);

    expect(() => sink.write("latest")).not.toThrow();
    expect(failures.some(({ operation }) => operation === "rotate")).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("latest\n");
  });

  it("drops a hard-capped write when the rotated path is not a regular file", () => {
    const failures: Array<{ operation: string; error: unknown }> = [];
    const path = join(dir, "runtime-raw-events-a1.jsonl");
    const sink = createRotatingFileSink(path, 20, {
      hardMaxBytes: true,
      onError: (info) => failures.push(info),
    });
    sink.write("a".repeat(19));
    mkdirSync(`${path}.1`);

    expect(() => sink.write("secret")).not.toThrow();
    expect(failures.map(({ operation }) => operation)).toEqual(["unsafe_generation"]);
    expect(readFileSync(path, "utf8")).toBe(`${"a".repeat(19)}\n`);
    expect(statSync(path).size).toBeLessThanOrEqual(20);
  });

  it("drops a single record larger than the hard cap", () => {
    const failures: Array<{ operation: string }> = [];
    const path = join(dir, "daemon.log");
    const sink = createRotatingFileSink(path, 20, {
      hardMaxBytes: true,
      onError: (info) => failures.push(info),
    });
    sink.write("x".repeat(20));
    expect(existsSync(path)).toBe(false);
    expect(failures).toEqual([expect.objectContaining({ operation: "oversize" })]);
  });

  it("removes pre-existing generations above the hard cap during secure preflight", () => {
    const path = join(dir, "daemon.log");
    writeFileSync(path, "active is too large");
    writeFileSync(`${path}.1`, "rotated is too large");
    const failures: Array<{ operation: string }> = [];
    const sink = createRotatingFileSink(path, 8, {
      mode: 0o600,
      hardMaxBytes: true,
      onError: (info) => failures.push(info),
    });

    expect(sink.secure()).toBe(true);

    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}.1`)).toBe(false);
    expect(failures.map(({ operation }) => operation)).toEqual([
      "oversize_generation",
      "oversize_generation",
    ]);
  });

  it("opens a stable rotated + active snapshot with pinned sizes", () => {
    const path = join(dir, "daemon.log");
    const sink = createRotatingFileSink(path, 8, { hardMaxBytes: true, mode: 0o600 });
    sink.write("old");
    sink.write("newer");
    const snapshot = sink.openSnapshot();
    sink.write("tail");
    expect(snapshot.files.map((file) => file.path)).toEqual([`${path}.1`, path]);
    const contents = snapshot.files.map((file) => {
      const buffer = Buffer.alloc(file.size);
      readSync(file.fd, buffer, 0, file.size, 0);
      return buffer.toString("utf8");
    });
    expect(contents).toEqual(["old\n", "newer\n"]);
    snapshot.close();
    expect(() => snapshot.close()).not.toThrow();
  });

  it("stops writing and returns empty snapshots after close() without recreating deleted files", () => {
    const path = join(dir, "daemon.log");
    const sink = createRotatingFileSink(path, 1024, { mode: 0o600, hardMaxBytes: true });
    sink.write("before-close");
    expect(existsSync(path)).toBe(true);

    sink.close();
    rmSync(path, { force: true });
    sink.write("after-close");

    expect(existsSync(path)).toBe(false);
    expect(sink.secure()).toBe(false);
    expect(sink.openSnapshot().files).toEqual([]);
  });

  it("avoids per-line chmod/fchmod churn during steady-state writes while keeping 0600 mode", () => {
    const path = join(dir, "fsm-trace.jsonl");
    const sink = createRotatingFileSink(path, 1024 * 1024, { mode: 0o600, hardMaxBytes: true });
    vi.mocked(chmodSync).mockClear();
    vi.mocked(fchmodSync).mockClear();

    for (let i = 0; i < 100; i += 1) sink.write(`event-${i}`);
    sink.close();

    expect(vi.mocked(chmodSync).mock.calls.length + vi.mocked(fchmodSync).mock.calls.length).toBeLessThanOrEqual(2);
    expectSecureMode(path, 0o600);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(100);
    expect(lines[0]).toBe("event-0");
    expect(lines[99]).toBe("event-99");
  });

  it("recreates path after external unlink instead of writing to an orphaned inode", () => {
    const path = join(dir, "daemon.log");
    const sink = createRotatingFileSink(path, 1024, { mode: 0o600, hardMaxBytes: true });
    sink.write("first");
    rmSync(path, { force: true });

    sink.write("recreated");
    sink.close();

    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("recreated\n");
    expectSecureMode(path, 0o600);
  });

  it("rejects external rename + symlink swap as unsafe_generation without writing to symlink target", () => {
    if (process.platform === "win32") return;
    const path = join(dir, "daemon.log");
    const target = join(dir, "victim.txt");
    writeFileSync(target, "untouched\n");
    const failures: Array<{ operation: string; error: unknown }> = [];
    const sink = createRotatingFileSink(path, 1024, {
      mode: 0o600,
      hardMaxBytes: true,
      onError: (info) => failures.push(info),
    });
    sink.write("before-swap");
    renameSync(path, join(dir, "moved.log"));
    symlinkSync(target, path);

    sink.write("must-not-leak");
    sink.close();

    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    expect(failures.map(({ operation }) => operation)).toContain("unsafe_generation");
  });

  it("uses real on-disk size for hardMaxBytes rotation after external append or truncate", () => {
    const path = join(dir, "daemon.log");
    const sink = createRotatingFileSink(path, 20, { mode: 0o600, hardMaxBytes: true });
    sink.write("abcd"); // 5 bytes
    // External append pushes active file to 17 bytes; next 5-byte write must rotate before writing.
    appendFileSync(path, "123456789012");
    sink.write("efgh"); // 5 bytes -> 17 + 5 > 20 -> rotates first!

    expect(readFileSync(`${path}.1`, "utf8")).toBe("abcd\n123456789012");
    expect(readFileSync(path, "utf8")).toBe("efgh\n");

    // External truncate shrinks active file to 0; next 19-byte write fits without rotating.
    truncateSync(path, 0);
    sink.write("x".repeat(18)); // 19 bytes <= 20
    sink.close();

    expect(readFileSync(`${path}.1`, "utf8")).toBe("abcd\n123456789012");
    expect(readFileSync(path, "utf8")).toBe(`${"x".repeat(18)}\n`);
  });

  it("re-hardens active file mode to 0600 if externally loosened to 0644", () => {
    if (process.platform === "win32") return;
    const path = join(dir, "daemon.log");
    const sink = createRotatingFileSink(path, 1024, { mode: 0o600, hardMaxBytes: true });
    sink.write("initial");
    chmodSync(path, 0o644);
    expect(statSync(path).mode & 0o777).toBe(0o644);

    sink.write("after-loosen");
    sink.close();

    expectSecureMode(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe("initial\nafter-loosen\n");
  });

  it("unlinks externally replaced oversize active file under hardMaxBytes without clobbering valid .1", () => {
    for (const opts of [
      { mode: 0o600, hardMaxBytes: true },
      { hardMaxBytes: true },
    ]) {
      const path = join(dir, opts.mode ? "oversize-mode.log" : "oversize-nomode.log");
      const failures: Array<{ operation: string }> = [];
      const sink = createRotatingFileSink(path, 16, {
        ...opts,
        onError: (info) => failures.push(info),
      });
      sink.write("first-valid"); // 12 bytes
      sink.write("second-ok"); // rotates first-valid -> .1, writes second-ok (10 bytes)
      expect(readFileSync(`${path}.1`, "utf8")).toBe("first-valid\n");

      // Case 1: external append pushes active > maxBytes
      appendFileSync(path, "0123456789abcdef"); // now 26 > 16
      sink.write("fresh-1");
      expect(readFileSync(`${path}.1`, "utf8")).toBe("first-valid\n");
      expect(readFileSync(path, "utf8")).toBe("fresh-1\n");
      expect(failures.map(({ operation }) => operation)).toContain("oversize_generation");

      // Case 2: external unlink + recreate with oversize file
      rmSync(path, { force: true });
      writeFileSync(path, "x".repeat(64));
      failures.length = 0;
      sink.write("fresh-2");
      expect(readFileSync(`${path}.1`, "utf8")).toBe("first-valid\n");
      expect(readFileSync(path, "utf8")).toBe("fresh-2\n");
      expect(failures.map(({ operation }) => operation)).toContain("oversize_generation");
    }
  });

  it("recovers a pre-existing 0000 owner file during secure preflight on POSIX", () => {
    if (process.platform === "win32") return;
    const path = join(dir, "locked.log");
    writeFileSync(path, "old\n");
    chmodSync(path, 0o000);
    const sink = createRotatingFileSink(path, 1024, { mode: 0o600, hardMaxBytes: true });
    expect(sink.secure()).toBe(true);
    sink.write("new");
    expectSecureMode(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe("old\nnew\n");
  });

  it("rejects a swapped POSIX FIFO without hanging the event loop", () => {
    if (process.platform === "win32") return;
    const path = join(dir, "fifo.log");
    const failures: Array<{ operation: string }> = [];
    const sink = createRotatingFileSink(path, 1024, {
      mode: 0o600,
      hardMaxBytes: true,
      onError: (info) => failures.push(info),
    });
    sink.write("before-fifo");
    rmSync(path, { force: true });
    execFileSync("mkfifo", [path]);

    sink.write("must-not-hang");
    expect(failures.map(({ operation }) => operation)).toContain("unsafe_generation");
  });

  it("rejects post-init symlink or junction swap when O_NOFOLLOW is unavailable (win32 path)", () => {
    const mutableConstants = constants as unknown as { O_NOFOLLOW?: number };
    const savedNoFollow = mutableConstants.O_NOFOLLOW;
    mutableConstants.O_NOFOLLOW = 0;
    try {
      const path = join(dir, "daemon-nofollow0.log");
      const failures: Array<{ operation: string }> = [];
      const sink = createRotatingFileSink(path, 1024, {
        mode: 0o600,
        hardMaxBytes: true,
        onError: (info) => failures.push(info),
      });
      sink.write("before-swap");
      renameSync(path, join(dir, "moved-nofollow0.log"));

      if (process.platform === "win32") {
        const junctionTarget = join(dir, "victim-dir");
        mkdirSync(junctionTarget);
        symlinkSync(junctionTarget, path, "junction");
        sink.write("must-not-follow");
      } else {
        const victim = join(dir, "victim-nofollow0.txt");
        writeFileSync(victim, "untouched\n");
        symlinkSync(victim, path);
        sink.write("must-not-follow");
        expect(readFileSync(victim, "utf8")).toBe("untouched\n");
      }
      expect(failures.map(({ operation }) => operation)).toContain("unsafe_generation");
    } finally {
      mutableConstants.O_NOFOLLOW = savedNoFollow;
    }
  });
});
