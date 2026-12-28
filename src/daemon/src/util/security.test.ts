import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { capturedDriverOpts } = vi.hoisted(() => ({
  capturedDriverOpts: [] as Array<{ redactEnvPatterns?: readonly RegExp[] }>,
}));

vi.mock("@alook/computer-driver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/computer-driver")>();
  return {
    ...actual,
    createComputerDriver: (opts?: Parameters<typeof actual.createComputerDriver>[0]) => {
      capturedDriverOpts.push({ redactEnvPatterns: opts?.redactEnvPatterns });
      return actual.createComputerDriver(opts);
    },
  };
});

import { createDaemonComputerDriver } from "../cli/computer-driver-factory.js";
import { readPrivateRegularFile, writePrivateTextExclusive } from "../cli/private-json-file.js";
import { clampTimeoutMs, MAX_TIMEOUT_MS, readBoundedRegularFileUtf8 } from "./security.js";

const tempDirs: string[] = [];
const isWin = process.platform === "win32";

function trySymlink(target: string, linkPath: string, type?: "file" | "dir" | "junction"): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (isWin && (err as NodeJS.ErrnoException)?.code === "EPERM") return false;
    throw err;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("clampTimeoutMs and private file O_NOFOLLOW helpers", () => {
  it("clamps delays to [0, MAX_TIMEOUT_MS] and guards non-finite inputs", () => {
    expect(MAX_TIMEOUT_MS).toBe(2_147_483_647);
    expect(clampTimeoutMs(-50)).toBe(0);
    expect(clampTimeoutMs(0)).toBe(0);
    expect(clampTimeoutMs(Number.NaN)).toBe(0);
    expect(clampTimeoutMs(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampTimeoutMs(Number.POSITIVE_INFINITY)).toBe(MAX_TIMEOUT_MS);
    expect(clampTimeoutMs(5_000)).toBe(5_000);
    expect(clampTimeoutMs(30 * 86_400_000)).toBe(MAX_TIMEOUT_MS);
  });

  it("readPrivateRegularFile & readBoundedRegularFileUtf8 enforce O_NOFOLLOW, regular-file, and bounded chunks", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-sec-file-"));
    tempDirs.push(dir);
    const regular = join(dir, "ok.txt");
    const large = join(dir, "large.txt");
    const link = join(dir, "link.txt");
    writePrivateTextExclusive(regular, "hello");
    const payload = "a".repeat(70 * 1024);
    writePrivateTextExclusive(large, payload);

    expect(readPrivateRegularFile(regular, 16)).toEqual({ ok: true, text: "hello" });
    expect(readBoundedRegularFileUtf8(regular, 16)).toBe("hello");
    expect(readPrivateRegularFile(large, 80 * 1024)).toEqual({ ok: true, text: payload });
    expect(readPrivateRegularFile(regular, 3)).toEqual({ ok: false, reason: "too_large" });
    expect(readBoundedRegularFileUtf8(regular, 3)).toBeNull();
    expect(readPrivateRegularFile(join(dir, "missing.txt"), 16)).toEqual({ ok: false, reason: "not_found" });
    expect(readPrivateRegularFile(join(regular, "not-a-dir"), 16)).toEqual({
      ok: false,
      reason: isWin ? "not_found" : "io_error",
    });
    expect(readPrivateRegularFile(join(dir, "bad\0name"), 16)).toEqual({ ok: false, reason: "io_error" });
    expect(readPrivateRegularFile(dir, 16)).toEqual({ ok: false, reason: "not_regular" });
    if (trySymlink(regular, link)) {
      expect(readPrivateRegularFile(link, 16)).toEqual({ ok: false, reason: "not_regular" });
      expect(readBoundedRegularFileUtf8(link, 16)).toBeNull();
      const loopA = join(dir, "loop-a");
      const loopB = join(dir, "loop-b");
      if (trySymlink(loopB, loopA, "dir") && trySymlink(loopA, loopB, "dir")) {
        expect(readPrivateRegularFile(join(loopA, "x"), 16)).toEqual({
          ok: false,
          reason: isWin ? "not_found" : "not_regular",
        });
      }
    }
  });

  it("createDaemonComputerDriver preserves ALOOK_ redaction even with custom redactEnvPatterns", async () => {
    capturedDriverOpts.length = 0;
    const driver = await createDaemonComputerDriver({}, { redactEnvPatterns: [/^CUSTOM_SECRET$/i] });
    try {
      const patterns = capturedDriverOpts.at(-1)?.redactEnvPatterns ?? [];
      expect(patterns.some((re) => re.test("ALOOK_INTERNAL_SECRET"))).toBe(true);
      expect(patterns.some((re) => re.test("alook_machine_key"))).toBe(true);
      expect(patterns.some((re) => re.test("CUSTOM_SECRET"))).toBe(true);
      expect(patterns.some((re) => re.test("PATH"))).toBe(false);
    } finally {
      await driver.dispose();
    }
  });

  it("writePrivateTextExclusive refuses overwriting existing files and symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-sec-write-"));
    tempDirs.push(dir);
    const target = join(dir, "target.txt");
    const link = join(dir, "link.txt");
    writeFileSync(target, "original", "utf8");

    expect(() => writePrivateTextExclusive(target, "overwrite")).toThrow();
    if (trySymlink(target, link)) {
      expect(() => writePrivateTextExclusive(link, "via-link")).toThrow();
    }
    expect(readPrivateRegularFile(target, 64)).toEqual({ ok: true, text: "original" });
  });
});
