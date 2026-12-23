import { describe, it, expect } from "vitest";
import { appendFallbackPathDir, mergeEnvLayers, type EnvLayer } from "./spawn-env.js";

describe("mergeEnvLayers", () => {
  it("applies non-sensitive layers in ascending precedence (higher wins)", () => {
    const layers: EnvLayer[] = [
      { name: "low", precedence: 10, vars: { A: "low", B: "low" } },
      { name: "high", precedence: 30, vars: { A: "high" } },
      { name: "mid", precedence: 20, vars: { B: "mid" } },
    ];
    const env = mergeEnvLayers({}, layers);
    expect(env.A).toBe("high");
    expect(env.B).toBe("mid");
  });

  it("keeps base values unless a layer overrides them", () => {
    const env = mergeEnvLayers({ KEEP: "base", OVER: "base" }, [
      { name: "x", precedence: 10, vars: { OVER: "layer" } },
    ]);
    expect(env.KEEP).toBe("base");
    expect(env.OVER).toBe("layer");
  });

  it("skips undefined values so a layer can omit without clobbering", () => {
    const env = mergeEnvLayers({ X: "base" }, [{ name: "x", precedence: 10, vars: { X: undefined } }]);
    expect(env.X).toBe("base");
  });

  it("applies sensitive layers AFTER all non-sensitive, regardless of precedence", () => {
    // A non-sensitive layer with higher numeric precedence must NOT beat a
    // sensitive layer with lower numeric precedence.
    const layers: EnvLayer[] = [
      { name: "loud", precedence: 999, vars: { TOKEN: "spoofed" } },
      { name: "credential", precedence: 1, sensitive: true, vars: { TOKEN: "real" } },
    ];
    const env = mergeEnvLayers({}, layers);
    expect(env.TOKEN).toBe("real");
  });

});

describe("appendFallbackPathDir", () => {
  it("appends fallback dir at the trailing end on POSIX so host PATH entries win and avoids duplicates", () => {
    const withHost = appendFallbackPathDir({ PATH: "/usr/local/bin:/usr/bin" }, "/opt/alook/node/bin", "linux");
    expect(withHost.PATH).toBe("/usr/local/bin:/usr/bin:/opt/alook/node/bin");

    const alreadyPresent = appendFallbackPathDir({ PATH: "/opt/alook/node/bin/:/usr/bin" }, "/opt/alook/node/bin", "linux");
    expect(alreadyPresent.PATH).toBe("/opt/alook/node/bin/:/usr/bin");

    const emptyPath = appendFallbackPathDir({}, "/opt/alook/node/bin", "linux");
    expect(emptyPath.PATH).toBe("/opt/alook/node/bin");
  });

  it("handles Windows Path casing, semicolon delimiter, case-insensitive deduplication, and ignores foreign POSIX fallback dirs", () => {
    const withMixedCase = appendFallbackPathDir(
      { Path: "C:\\Program Files\\nodejs;C:\\Windows\\System32" },
      "C:\\Users\\alice\\AppData\\Local\\Alook\\runtime\\node",
      "win32",
    );
    expect(withMixedCase.Path).toBe(
      "C:\\Program Files\\nodejs;C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Local\\Alook\\runtime\\node",
    );
    expect(withMixedCase.PATH).toBeUndefined();

    const dedup = appendFallbackPathDir(
      { Path: "c:\\users\\alice\\appdata\\local\\alook\\runtime\\node\\;C:\\Windows\\System32" },
      "C:\\Users\\alice\\AppData\\Local\\Alook\\runtime\\node",
      "win32",
    );
    expect(dedup.Path).toBe("c:\\users\\alice\\appdata\\local\\alook\\runtime\\node\\;C:\\Windows\\System32");

    const foreignDir = appendFallbackPathDir({ Path: "C:\\Windows\\System32" }, "/opt/homebrew/bin", "win32");
    expect(foreignDir.Path).toBe("C:\\Windows\\System32");
  });
});
