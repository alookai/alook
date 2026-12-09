import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { probeCliRuntime } from "../../internal/probe.js";
import { resolveCodexCommand } from "./command.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codex app discovery "));
  roots.push(root);
  const deps = {
    homeDir: join(root, "user"),
    applicationsDirectory: join(root, "Applications"),
    linuxApplicationDirectories: [join(root, "usr", "lib"), join(root, "opt"), join(root, "usr", "share")],
    snapDirectory: join(root, "snap"),
    which: vi.fn((): string | null => null),
  };
  const install = (app: string, user = false, executable = true, nested = false) => {
    const binary = join(user ? join(deps.homeDir, "Applications") : deps.applicationsDirectory, `${app}.app`, "Contents", "Resources", ...(nested ? ["codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"] : ["codex"]));
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, executable ? 0o755 : 0o644);
    return binary;
  };
  const installLinux = (relativeSegments: string[], executable = true) => {
    const binary = join(root, ...relativeSegments);
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, executable ? 0o755 : 0o644);
    return binary;
  };
  return { deps, install, installLinux };
}

describe("Codex App command discovery", () => {
  it("honors an explicit command without probing other installations", () => {
    const f = fixture();
    f.install("Codex");
    expect(resolveCodexCommand(" /custom codex/bin ", f.deps, "darwin", "codex-app")).toBe("/custom codex/bin");
    expect(f.deps.which).not.toHaveBeenCalled();
  });

  it.each(["Codex", "ChatGPT"])("finds the %s App in system and user Applications", (app) => {
    const f = fixture();
    const user = f.install(app, true);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(user);
    const system = f.install(app);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(system);
  });

  it.skipIf(process.platform === "win32")("skips a non-executable bundle and uses the next runnable candidate", () => {
    const f = fixture();
    f.install("Codex", false, false);
    const usable = f.install("ChatGPT", true);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(usable);
  });

  it("prefers Codex over the legacy ChatGPT bundle", () => {
    const f = fixture();
    f.install("ChatGPT");
    const current = f.install("Codex", true);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(current);
  });

  it.each(["linux", "win32"] as const)("does not search macOS bundles on %s", (platform) => {
    const f = fixture();
    f.install("Codex");
    expect(resolveCodexCommand(undefined, f.deps, platform, "codex-app")).toBeUndefined();
  });

  it("returns unavailable when no runnable candidate exists", () => {
    expect(resolveCodexCommand(undefined, fixture().deps, "darwin", "codex-app")).toBeUndefined();
  });
});


describe("explicit Codex sources", () => {
  it("finds two independent programs when PATH and App are installed", () => {
    const f = fixture();
    const app = f.install("Codex");
    f.deps.which.mockReturnValue("/cli/codex");
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(app);
    expect(f.deps.which).not.toHaveBeenCalled();
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-cli")).toBe("/cli/codex");
  });

  it("does not use the App when the CLI is missing", () => {
    const f = fixture();
    f.install("Codex");
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-cli")).toBeUndefined();
  });

  it("does not use PATH when the App is missing", () => {
    const f = fixture();
    f.deps.which.mockReturnValue("/cli/codex");
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBeUndefined();
    expect(f.deps.which).not.toHaveBeenCalled();
  });

  it.each(["linux", "win32"] as const)("does not use PATH as an App on %s", (platform) => {
    const f = fixture();
    f.install("Codex");
    f.deps.which.mockReturnValue("/cli/codex");
    expect(resolveCodexCommand(undefined, f.deps, platform, "codex-app")).toBeUndefined();
  });

  it.each(["codex-app", "codex-cli"] as const)("honors an explicit override for %s", (backend) => {
    const f = fixture();
    expect(resolveCodexCommand(" /custom/codex ", f.deps, "linux", backend)).toBe("/custom/codex");
    expect(f.deps.which).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform === "win32")("executes the selected App and CLI version programs independently", () => {
  const f = fixture();
  const app = f.install("Codex");
  const cli = join(f.deps.homeDir, "standalone-codex");
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(app, "#!/bin/sh\nprintf 'codex-app 1.2.3\\n'\n");
  writeFileSync(cli, "#!/bin/sh\nprintf 'codex-cli 4.5.6\\n'\n");
  chmodSync(cli, 0o755);
  f.deps.which.mockReturnValue(cli);
  expect(probeCliRuntime("codex", {}, resolveCodexCommand(undefined, f.deps, "darwin", "codex-app"))).toEqual({ status: "healthy", version: "codex-app 1.2.3" });
  expect(probeCliRuntime("codex", {}, resolveCodexCommand(undefined, f.deps, "darwin", "codex-cli"))).toEqual({ status: "healthy", version: "codex-cli 4.5.6" });
});


describe("nested CodexCLI.app layout", () => {
  it.each(["Codex", "ChatGPT"])("finds the current %s executable in both Applications roots", (app) => {
    const f = fixture();
    const user = f.install(app, true, true, true);
    f.deps.which.mockReturnValue("/standalone/codex");
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(user);
    const system = f.install(app, false, true, true);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(system);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-cli")).toBe("/standalone/codex");
    f.deps.which.mockReturnValue(null);
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-cli")).toBeUndefined();
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(system);
  });

  it.skipIf(process.platform === "win32")("uses the compatible flat layout when the nested binary cannot execute", () => {
    const f = fixture();
    f.install("Codex", false, false, true);
    const flat = f.install("Codex");
    expect(resolveCodexCommand(undefined, f.deps, "darwin", "codex-app")).toBe(flat);
  });
});

describe("Linux Codex App and CLI discovery", () => {
  it.skipIf(process.platform === "win32")("finds Linux ChatGPT/Codex desktop app binaries across system, user, and snap roots without using PATH", () => {
    const f = fixture();
    f.deps.which.mockReturnValue("/usr/local/bin/codex");
    const snap = f.installLinux(["snap", "chatgpt", "current", "resources", "codex"]);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-app")).toBe(snap);

    const userLocal = f.installLinux(["user", ".local", "share", "chatgpt", "resources", "codex"]);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-app")).toBe(userLocal);

    const chatgptSystem = f.installLinux(["usr", "lib", "chatgpt", "resources", "codex"]);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-app")).toBe(chatgptSystem);

    const codexOpt = f.installLinux(["opt", "codex", "resources", "bin", "codex"]);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-app")).toBe(codexOpt);
    expect(f.deps.which).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("skips non-executable Linux desktop binaries and falls back to the next runnable candidate", () => {
    const f = fixture();
    f.installLinux(["usr", "lib", "codex", "resources", "codex"], false);
    const usable = f.installLinux(["usr", "lib", "chatgpt", "resources", "codex"], true);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-app")).toBe(usable);
  });

  it.skipIf(process.platform === "win32")("keeps codex-cli isolated from Linux desktop apps while supporting ~/.local/bin/codex fallback", () => {
    const f = fixture();
    f.installLinux(["usr", "lib", "chatgpt", "resources", "codex"]);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-cli")).toBeUndefined();

    const userCli = f.installLinux(["user", ".local", "bin", "codex"]);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-cli")).toBe(userCli);
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-app")).toBe(
      join(f.deps.linuxApplicationDirectories[0]!, "chatgpt", "resources", "codex"),
    );

    f.deps.which.mockReturnValue("/usr/local/bin/codex");
    expect(resolveCodexCommand(undefined, f.deps, "linux", "codex-cli")).toBe("/usr/local/bin/codex");
  });
});
