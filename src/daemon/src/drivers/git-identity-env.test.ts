import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildGitIdentityEnv, readHostGitIdentity, resetHostGitIdentityCache } from "./git-identity-env";

const mockExecFileSync = vi.fn();
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

describe("buildGitIdentityEnv", () => {
  it("normal identity — plain name, name.disc@alook.ai email, author===committer", () => {
    const env = buildGitIdentityEnv({ agentName: "Claudette", discriminator: "9873" });
    expect(env.GIT_AUTHOR_NAME).toBe("Claudette");
    expect(env.GIT_AUTHOR_EMAIL).toBe("claudette.9873@alook.ai");
    expect(env.GIT_COMMITTER_NAME).toBe(env.GIT_AUTHOR_NAME);
    expect(env.GIT_COMMITTER_EMAIL).toBe(env.GIT_AUTHOR_EMAIL);
  });

  it("name with spaces/punct — email local-part is ASCII-slugged, display name kept plain", () => {
    const env = buildGitIdentityEnv({ agentName: "Bot One!", discriminator: "0007" });
    expect(env.GIT_AUTHOR_NAME).toBe("Bot One!");
    expect(env.GIT_AUTHOR_EMAIL).toBe("bot-one.0007@alook.ai");
  });

  it("non-ASCII/emoji name — empty ASCII slug dropped, email falls back to disc only, display keeps UTF-8", () => {
    const env = buildGitIdentityEnv({ agentName: "𝔄🎉", discriminator: "1043" });
    expect(env.GIT_AUTHOR_NAME).toBe("𝔄🎉");
    expect(env.GIT_AUTHOR_EMAIL).toBe("1043@alook.ai");
  });

  it("strips control chars / newlines from the name (guards commit-metadata injection)", () => {
    const env = buildGitIdentityEnv({ agentName: "Evil\r\nBot\x00 X", discriminator: "1234" });
    // Control chars removed; the surviving space between "Bot" and "X" stays.
    expect(env.GIT_AUTHOR_NAME).toBe("EvilBot X");
    expect(env.GIT_AUTHOR_NAME).not.toMatch(/[\n\r\x00]/);
    expect(env.GIT_AUTHOR_EMAIL).toBe("evilbot-x.1234@alook.ai");
  });

  it("missing identity — falls back to a valid generic identity, never empty", () => {
    const env = buildGitIdentityEnv({});
    expect(env.GIT_AUTHOR_NAME).toBe("Alook Agent");
    expect(env.GIT_AUTHOR_EMAIL).toBe("alook-agent@alook.ai");
    for (const v of Object.values(env)) expect(v).not.toBe("");
  });

  it("name present but no discriminator — email local-part is just the name slug", () => {
    const env = buildGitIdentityEnv({ agentName: "Claudette" });
    expect(env.GIT_AUTHOR_NAME).toBe("Claudette");
    expect(env.GIT_AUTHOR_EMAIL).toBe("claudette@alook.ai");
  });

  it("email local-part is always email-safe ([a-z0-9.-])", () => {
    const env = buildGitIdentityEnv({ agentName: "A B_c", discriminator: "0001" });
    expect(env.GIT_AUTHOR_EMAIL).toMatch(/^[a-z0-9.-]+@alook\.ai$/);
  });

  it("same name AND discriminator ⇒ same identity (accepted collision — no agentId suffix)", () => {
    const a = buildGitIdentityEnv({ agentName: "Twin", discriminator: "1043" });
    const b = buildGitIdentityEnv({ agentName: "Twin", discriminator: "1043" });
    expect(a.GIT_AUTHOR_EMAIL).toBe(b.GIT_AUTHOR_EMAIL);
    expect(a.GIT_AUTHOR_EMAIL).toBe("twin.1043@alook.ai");
  });

  it("host user present (name+email) ⇒ AUTHOR = human owner, COMMITTER = agent (two-author split)", () => {
    const env = buildGitIdentityEnv({
      agentName: "Claudette",
      discriminator: "9873",
      hostUser: { name: "Gus", email: "gus@example.com" },
    });
    // Author = the human owner (they wrote it).
    expect(env.GIT_AUTHOR_NAME).toBe("Gus");
    expect(env.GIT_AUTHOR_EMAIL).toBe("gus@example.com");
    // Committer = the agent (it applied it).
    expect(env.GIT_COMMITTER_NAME).toBe("Claudette");
    expect(env.GIT_COMMITTER_EMAIL).toBe("claudette.9873@alook.ai");
  });

  it("host user with only a name (no email) ⇒ not enough to attribute → agent is both", () => {
    const env = buildGitIdentityEnv({
      agentName: "Claudette",
      discriminator: "9873",
      hostUser: { name: "Gus" },
    });
    expect(env.GIT_AUTHOR_NAME).toBe("Claudette");
    expect(env.GIT_AUTHOR_EMAIL).toBe("claudette.9873@alook.ai");
    expect(env.GIT_COMMITTER_NAME).toBe("Claudette");
    expect(env.GIT_COMMITTER_EMAIL).toBe("claudette.9873@alook.ai");
  });

  it("host user with only an email (no name) ⇒ not enough to attribute → agent is both", () => {
    const env = buildGitIdentityEnv({
      agentName: "Claudette",
      discriminator: "9873",
      hostUser: { email: "gus@example.com" },
    });
    expect(env.GIT_AUTHOR_NAME).toBe("Claudette");
    expect(env.GIT_AUTHOR_EMAIL).toBe("claudette.9873@alook.ai");
  });

  it("host user name is control-char/newline sanitized (commit-metadata injection guard)", () => {
    const env = buildGitIdentityEnv({
      agentName: "Claudette",
      discriminator: "9873",
      hostUser: { name: "Real\r\nHuman", email: "h@x.com" },
    });
    expect(env.GIT_AUTHOR_NAME).toBe("RealHuman");
    expect(env.GIT_AUTHOR_NAME).not.toMatch(/[\n\r\x00]/);
    expect(env.GIT_AUTHOR_EMAIL).toBe("h@x.com");
  });

  it("empty-string host name/email ⇒ treated as absent → agent is both", () => {
    const env = buildGitIdentityEnv({
      agentName: "Claudette",
      discriminator: "9873",
      hostUser: { name: "", email: "" },
    });
    expect(env.GIT_AUTHOR_NAME).toBe("Claudette");
    expect(env.GIT_AUTHOR_EMAIL).toBe("claudette.9873@alook.ai");
  });
});

describe("readHostGitIdentity", () => {
  beforeEach(() => {
    resetHostGitIdentityCache();
    mockExecFileSync.mockReset();
  });

  // Drive execFileSync("git", ["config","--get", <key>], …) by key.
  const byKey = (map: Record<string, { value?: string; throw?: unknown }>) =>
    (_git: string, args: string[]) => {
      const key = args[args.length - 1];
      const r = map[key] ?? {};
      if ("throw" in r && r.throw !== undefined) throw r.throw;
      return (r.value ?? "") + "\n";
    };
  const exit1 = () => Object.assign(new Error("exit 1"), { status: 1 }); // unset key
  const timeout = () => Object.assign(new Error("ETIMEDOUT"), { /* no numeric status */ });

  it("reads name + email from git config", () => {
    mockExecFileSync.mockImplementation(byKey({ "user.name": { value: "Gus" }, "user.email": { value: "gus@x.com" } }));
    expect(readHostGitIdentity()).toEqual({ name: "Gus", email: "gus@x.com" });
  });

  it("unset keys (clean exit-1) ⇒ null, and it's CACHED (definitive not-configured)", () => {
    mockExecFileSync.mockImplementation(byKey({ "user.name": { throw: exit1() }, "user.email": { throw: exit1() } }));
    expect(readHostGitIdentity()).toBeNull();
    // Second call must NOT re-invoke git — a definitive unset is cached.
    mockExecFileSync.mockClear();
    expect(readHostGitIdentity()).toBeNull();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it("TRANSIENT failure (no numeric status) is NOT cached — next spawn re-reads and recovers", () => {
    // First spawn: git times out on both reads → undefined, but transient → no cache.
    mockExecFileSync.mockImplementation(byKey({ "user.name": { throw: timeout() }, "user.email": { throw: timeout() } }));
    expect(readHostGitIdentity()).toBeNull();
    // Second spawn: git answers → the owner identity is recovered (NOT poisoned
    // by the first unlucky timeout). This is Blair's finding.
    mockExecFileSync.mockImplementation(byKey({ "user.name": { value: "Gus" }, "user.email": { value: "gus@x.com" } }));
    expect(readHostGitIdentity()).toEqual({ name: "Gus", email: "gus@x.com" });
  });

  it("one field transient ⇒ whole read treated as non-definitive (not cached)", () => {
    mockExecFileSync.mockImplementation(byKey({ "user.name": { value: "Gus" }, "user.email": { throw: timeout() } }));
    const first = readHostGitIdentity();
    expect(first).toEqual({ name: "Gus", email: undefined });
    // Not cached (email read was transient) → re-read picks up the now-available email.
    mockExecFileSync.mockImplementation(byKey({ "user.name": { value: "Gus" }, "user.email": { value: "gus@x.com" } }));
    expect(readHostGitIdentity()).toEqual({ name: "Gus", email: "gus@x.com" });
  });

  it("passes non-interactive git defaults without clobbering explicit non-blank overrides", () => {
    const prev = {
      GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
      GCM_INTERACTIVE: process.env.GCM_INTERACTIVE,
      GIT_EDITOR: process.env.GIT_EDITOR,
      GIT_SEQUENCE_EDITOR: process.env.GIT_SEQUENCE_EDITOR,
    };
    delete process.env.GIT_TERMINAL_PROMPT;
    delete process.env.GCM_INTERACTIVE;
    process.env.GIT_EDITOR = "code --wait";
    process.env.GIT_SEQUENCE_EDITOR = "  ";
    try {
      mockExecFileSync.mockImplementation(
        byKey({ "user.name": { value: "Gus" }, "user.email": { value: "gus@x.com" } }),
      );
      expect(readHostGitIdentity()).toEqual({ name: "Gus", email: "gus@x.com" });
      const opts = mockExecFileSync.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv } | undefined;
      expect(opts?.env?.GIT_TERMINAL_PROMPT).toBe("0");
      expect(opts?.env?.GCM_INTERACTIVE).toBe("never");
      expect(opts?.env?.GIT_EDITOR).toBe("code --wait");
      expect(opts?.env?.GIT_SEQUENCE_EDITOR).toBe("true");
      expect(opts?.env).not.toHaveProperty("GIT_ASKPASS");
      expect(opts?.env).not.toHaveProperty("SSH_ASKPASS");
      expect(opts?.env).not.toHaveProperty("GIT_SSH_COMMAND");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
