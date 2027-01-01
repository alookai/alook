import { describe, expect, it } from "vitest";
import { buildTriggerChildEnv } from "./runner.js";

describe("buildTriggerChildEnv", () => {
  it("injects non-interactive git defaults while scrubbing daemon secrets", () => {
    const env = buildTriggerChildEnv(
      {
        PATH: "/usr/bin",
        ALOOK_MACHINE_KEY: "cmk_secret",
        ALOOK_PROXY_TOKEN_FILE: "/tmp/token",
      },
      { TRIGGER_FLAG: "1" },
      "linux",
    );
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GCM_INTERACTIVE).toBe("never");
    expect(env.GIT_EDITOR).toBe("true");
    expect(env.GIT_SEQUENCE_EDITOR).toBe("true");
    expect(env.TRIGGER_FLAG).toBe("1");
    expect(env).not.toHaveProperty("ALOOK_MACHINE_KEY");
    expect(env).not.toHaveProperty("ALOOK_PROXY_TOKEN_FILE");
    expect(env).not.toHaveProperty("GIT_ASKPASS");
    expect(env).not.toHaveProperty("SSH_ASKPASS");
    expect(env).not.toHaveProperty("GIT_SSH_COMMAND");
  });

  it("preserves explicit overrides using POSIX exact-case and win32 case-insensitive matching", () => {
    const posix = buildTriggerChildEnv(
      {
        git_editor: "vim",
        GIT_SEQUENCE_EDITOR: "ed",
        GCM_INTERACTIVE: "",
      },
      undefined,
      "linux",
    );
    expect(posix.GIT_EDITOR).toBe("true");
    expect(posix.GIT_SEQUENCE_EDITOR).toBe("ed");
    expect(posix.GCM_INTERACTIVE).toBe("never");

    const win = buildTriggerChildEnv(
      {
        Git_Editor: "notepad.exe",
        git_terminal_prompt: "   ",
      },
      undefined,
      "win32",
    );
    expect(win.Git_Editor).toBe("notepad.exe");
    expect(win).not.toHaveProperty("GIT_EDITOR");
    expect(win.GIT_TERMINAL_PROMPT).toBe("0");
    expect(win).not.toHaveProperty("git_terminal_prompt");
    expect(win.GCM_INTERACTIVE).toBe("never");
    expect(win.GIT_SEQUENCE_EDITOR).toBe("true");
  });
});
