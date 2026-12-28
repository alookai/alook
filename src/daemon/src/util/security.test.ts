import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readPrivateRegularFile, writePrivateTextExclusive } from "../cli/private-json-file.js";
import { clampTimeoutMs, MAX_TIMEOUT_MS } from "./security.js";

const tempDirs: string[] = [];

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
    expect(clampTimeoutMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampTimeoutMs(5_000)).toBe(5_000);
    expect(clampTimeoutMs(30 * 86_400_000)).toBe(MAX_TIMEOUT_MS);
  });

  it("readPrivateRegularFile enforces O_NOFOLLOW, regular-file check, and bounded maxBytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-sec-file-"));
    tempDirs.push(dir);
    const regular = join(dir, "ok.txt");
    const link = join(dir, "link.txt");
    writePrivateTextExclusive(regular, "hello");
    symlinkSync(regular, link);

    expect(readPrivateRegularFile(regular, 16)).toEqual({ ok: true, text: "hello" });
    expect(readPrivateRegularFile(regular, 3)).toEqual({ ok: false, reason: "too_large" });
    expect(readPrivateRegularFile(link, 16)).toEqual({ ok: false, reason: "not_regular" });
    expect(readPrivateRegularFile(join(dir, "missing.txt"), 16)).toEqual({ ok: false, reason: "not_found" });
    expect(readPrivateRegularFile(dir, 16)).toEqual({ ok: false, reason: "not_regular" });
  });

  it("writePrivateTextExclusive refuses overwriting existing files and symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-sec-write-"));
    tempDirs.push(dir);
    const target = join(dir, "target.txt");
    const link = join(dir, "link.txt");
    writeFileSync(target, "original", "utf8");
    symlinkSync(target, link);

    expect(() => writePrivateTextExclusive(target, "overwrite")).toThrow();
    expect(() => writePrivateTextExclusive(link, "via-link")).toThrow();
    expect(readPrivateRegularFile(target, 64)).toEqual({ ok: true, text: "original" });
  });
});
