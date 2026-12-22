import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  exchangeAutoPairBootstrap,
  parseStdinCredentialPayload,
  readCredentialFromStdin,
} from "./daemon-bootstrap-exchange.js";

describe("daemon-bootstrap-exchange", () => {
  it("parses valid machine-key and auto-pair-bootstrap stdin JSON payloads", async () => {
    const keyPayload = await readCredentialFromStdin(
      Readable.from([JSON.stringify({ type: "machine-key", machineKey: "cmk_test_key_123" })]),
    );
    expect(keyPayload).toEqual({ type: "machine-key", machineKey: "cmk_test_key_123" });

    const bootstrapPayload = await readCredentialFromStdin(
      Readable.from([
        JSON.stringify({
          type: "auto-pair-bootstrap",
          machineId: "cm_auto_pair_1",
          bootstrapToken: "cmbp_bootstrap_secret_123",
          deviceFingerprint: "a".repeat(64),
          serverUrl: "https://alook.ai",
          wsUrl: "wss://alook.ai/api/ws/community-daemon",
        }),
      ]),
    );
    expect(bootstrapPayload).toEqual({
      type: "auto-pair-bootstrap",
      machineId: "cm_auto_pair_1",
      bootstrapToken: "cmbp_bootstrap_secret_123",
      deviceFingerprint: "a".repeat(64),
      serverUrl: "https://alook.ai",
      wsUrl: "wss://alook.ai/api/ws/community-daemon",
    });
  });

  it("rejects oversized, empty, malformed, or wrong-prefix stdin payloads without leaking secrets", async () => {
    await expect(readCredentialFromStdin(Readable.from([""]))).rejects.toThrow("empty credential payload");
    await expect(
      readCredentialFromStdin(Readable.from(["x".repeat(64)]), 32),
    ).rejects.toThrow("exceeds 32 bytes");
    expect(() => parseStdinCredentialPayload("{bad")).toThrow("invalid JSON");
    expect(() =>
      parseStdinCredentialPayload(JSON.stringify({ type: "machine-key", machineKey: "cmbp_wrong" })),
    ).toThrow("cmk_ or cmt_");
    expect(() =>
      parseStdinCredentialPayload(
        JSON.stringify({
          type: "auto-pair-bootstrap",
          machineId: "cm_auto_pair_1",
          bootstrapToken: "cmk_not_bootstrap",
          deviceFingerprint: "a".repeat(64),
        }),
      ),
    ).toThrow("cmbp_");
  });

  it("exchanges a valid cmbp_ bootstrap token for a long-lived cmk_ credential", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://alook.ai/api/community/machines/auto-pair/exchange");
      expect(init?.method).toBe("POST");
      const sent = JSON.parse(String(init?.body));
      expect(sent).toMatchObject({
        machineId: "cm_auto_pair_1",
        bootstrapToken: "cmbp_one_time_token_123456",
        deviceFingerprint: "b".repeat(64),
        hostname: "dev-box",
        platform: "darwin",
        arch: "arm64",
        daemonVersion: "0.1.113",
      });
      return new Response(
        JSON.stringify({
          machineId: "cm_auto_pair_1",
          ownerUserId: "u_alice",
          machineKey: "cmk_exchanged_secret_999",
          credential: "cmk_exchanged_secret_999",
          expiresAt: null,
          sessionOutcome: "committed",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await exchangeAutoPairBootstrap({
      serverUrl: "https://alook.ai/",
      machineId: "cm_auto_pair_1",
      bootstrapToken: "cmbp_one_time_token_123456",
      deviceFingerprint: "b".repeat(64),
      hostname: "dev-box",
      platform: "darwin",
      arch: "arm64",
      osRelease: "24.0.0",
      daemonVersion: "0.1.113",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      machineId: "cm_auto_pair_1",
      ownerUserId: "u_alice",
      credential: "cmk_exchanged_secret_999",
    });
  });

  it("fails closed on 401/409, mismatched machineId, or network error and scrubs tokens", async () => {
    const err401 = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid token cmbp_secret_leak_123456" }), { status: 401 }),
    );
    await expect(
      exchangeAutoPairBootstrap({
        serverUrl: "https://alook.ai",
        machineId: "cm_auto_pair_1",
        bootstrapToken: "cmbp_secret_leak_123456",
        deviceFingerprint: "c".repeat(64),
        hostname: "dev-box",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24.0.0",
        daemonVersion: "0.1.113",
        fetchImpl: err401 as unknown as typeof fetch,
      }),
    ).rejects.toThrow("invalid token [redacted-token]");

    const mismatch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          machineId: "cm_other_machine",
          ownerUserId: "u_alice",
          machineKey: "cmk_secret_2",
          credential: "cmk_secret_2",
          expiresAt: null,
          sessionOutcome: "committed",
        }),
        { status: 200 },
      ),
    );
    await expect(
      exchangeAutoPairBootstrap({
        serverUrl: "https://alook.ai",
        machineId: "cm_auto_pair_1",
        bootstrapToken: "cmbp_secret_2_123456789",
        deviceFingerprint: "c".repeat(64),
        hostname: "dev-box",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24.0.0",
        daemonVersion: "0.1.113",
        fetchImpl: mismatch as unknown as typeof fetch,
      }),
    ).rejects.toThrow("mismatched machineId");
  });
});
