import { describe, expect, it } from "vitest";
import { scrubDriverError, scrubDriverErrorMessage, stableErrorCode } from "./errors.js";

describe("public driver error scrubbing", () => {
  it("removes credentials, email, query values, and filesystem paths", () => {
    const message = scrubDriverErrorMessage(
      "Bearer abc.def sk-proj-secret user@example.com https://api.invalid/x?token=secret at /Users/alice/private/file.json",
    );
    expect(message).not.toContain("abc.def");
    expect(message).not.toContain("sk-proj-secret");
    expect(message).not.toContain("user@example.com");
    expect(message).not.toContain("token=secret");
    expect(message).not.toContain("/Users/alice");
  });

  it("preserves the typed error classification while scrubbing its message", () => {
    expect(scrubDriverError({
      category: "internal",
      code: "prepare_failed",
      message: "failed under /Users/alice/private",
      retryable: false,
    })).toEqual({
      category: "internal",
      code: "prepare_failed",
      message: "failed under [redacted-path]",
      retryable: false,
    });
  });

  it("scrubs assignment, JSON, Basic auth, whitespace paths, and nested details", () => {
    const message = scrubDriverErrorMessage(
      'apiKey=supersecret {"apiKey":"jsonsecret"} Authorization: Basic abc123 at /Users/Alice Smith/private key.json',
    );
    for (const secret of ["supersecret", "jsonsecret", "abc123", "Alice Smith", "private key.json"]) {
      expect(message).not.toContain(secret);
    }

    const scrubbed = scrubDriverError({
      category: "sdk",
      code: "vendor said /Users/Alice/private",
      message: "failed",
      retryable: false,
      details: {
        apiKey: "detail-secret",
        nested: { authorization: "Basic nested-secret", path: "/Users/Alice Smith/private key.json", attempts: 2, absent: null },
      },
    });
    expect(scrubbed.code).toBe("runtime_error");
    expect(JSON.stringify(scrubbed.details)).not.toMatch(/detail-secret|nested-secret|Alice Smith|private key/);
    expect(scrubbed.details).toMatchObject({ nested: { attempts: 2, absent: null } });
  });

  it("scrubs provider-prefixed and compound credential assignment names", () => {
    const message = scrubDriverErrorMessage(
      "OPENAI_API_KEY=supersecret ANTHROPIC_API_KEY=othersecret AWS_SECRET_ACCESS_KEY=awssecret client_secret=clientsecret",
    );
    expect(message).not.toMatch(/supersecret|othersecret|awssecret|clientsecret/);
  });

  it("rejects vendor text as a public machine-readable code", () => {
    expect(stableErrorCode("ENOENT", "probe_failed")).toBe("ENOENT");
    expect(stableErrorCode("failed at /Users/alice secret", "probe_failed")).toBe("probe_failed");
  });

  it("redacts all Alook tokens, Bearer/Basic auth, provider keys, URL userinfo, and PEM private keys in O(n)", () => {
    const secrets = [
      "cmk_machineKey123",
      "cmt_token456",
      "crk_runner789",
      "vch_voucherSecret001",
      "aac_accessCodeSecret002",
      "tok/with+plus=pad",
      "dXNlcjpwYXNz==",
      "ghp_1234567890abcdef1234",
      "gho_1234567890abcdef1234",
      "ghu_1234567890abcdef1234",
      "ghs_1234567890abcdef1234",
      "ghr_1234567890abcdef1234",
      "github_pat_11ABCDEF_secretpart99",
      "glpat-AbCdEf1234567890_xy",
      "AIzaSyD1234567890abcdef123456",
      "AKIAIOSFODNN7EXAMPLE",
      "npm_AbCdEf12345678901234",
      "myuser:mypassword",
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBK",
    ];
    const input = [
      `tokens ${secrets[0]} ${secrets[1]} ${secrets[2]} ${secrets[3]} ${secrets[4]}`,
      `Bearer ${secrets[5]} Basic ${secrets[6]}`,
      `providers ${secrets.slice(7, 17).join(" ")}`,
      `url https://${secrets[17]}@git.example.test`,
      `-----BEGIN RSA PRIVATE KEY-----\n${secrets[18]}\n-----END RSA PRIVATE KEY-----`,
    ].join(" ");

    const scrubbed = scrubDriverErrorMessage(input);
    for (const secret of secrets) {
      expect(scrubbed).not.toContain(secret);
    }
    expect(scrubbed).toContain("[redacted-private-key]");
    expect(scrubbed).toContain("https://[redacted]@git.example.test");
    expect(scrubDriverErrorMessage("https://alice:pw123@git.example.test/org/repo.git")).not.toContain("pw123");

    // Truncated PEM blocks (BEGIN without END) must still be redacted to end of text
    const truncatedPem = scrubDriverErrorMessage("failed: -----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0");
    expect(truncatedPem).toBe("failed: [redacted-private-key]");

    // Benign prose and npm_* env vars must not be falsely redacted
    expect(scrubDriverErrorMessage("Basic auth failed while reading npm_execpath and npm_config_registry")).toBe(
      "Basic auth failed while reading npm_execpath and npm_config_registry",
    );

    // Repeated unmatched BEGIN markers must remain linear-time (no ReDoS)
    const unmatched = "-----BEGIN RSA PRIVATE KEY----- ".repeat(500);
    const start = performance.now();
    expect(scrubDriverErrorMessage(unmatched)).toBe("[redacted-private-key]");
    expect(performance.now() - start).toBeLessThan(50);
  });
});
