import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  parseStdinCredentialPayload,
  readCredentialFromStdin,
} from "./daemon-bootstrap-exchange.js";

describe("daemon-bootstrap-exchange", () => {
  it("parses valid machine-key stdin JSON payloads for both cmk_ and cmt_ keys", async () => {
    const cmkPayload = await readCredentialFromStdin(
      Readable.from([JSON.stringify({ type: "machine-key", machineKey: "cmk_test_key_123" })]),
    );
    expect(cmkPayload).toEqual({ type: "machine-key", machineKey: "cmk_test_key_123" });

    const cmtPayload = await readCredentialFromStdin(
      Readable.from([JSON.stringify({ type: "machine-key", machineKey: "cmt_pair_token_456" })]),
    );
    expect(cmtPayload).toEqual({ type: "machine-key", machineKey: "cmt_pair_token_456" });
  });

  it("rejects oversized, empty, malformed, wrong-prefix, or unsupported stdin payloads", async () => {
    await expect(readCredentialFromStdin(Readable.from([""]))).rejects.toThrow("empty credential payload");
    await expect(
      readCredentialFromStdin(Readable.from(["x".repeat(64)]), 32),
    ).rejects.toThrow("exceeds 32 bytes");
    expect(() => parseStdinCredentialPayload("{bad")).toThrow("invalid JSON");
    expect(() =>
      parseStdinCredentialPayload(JSON.stringify({ type: "machine-key", machineKey: "invalid_prefix" })),
    ).toThrow("cmk_ or cmt_");
    expect(() =>
      parseStdinCredentialPayload(JSON.stringify({ type: "unknown-mode", machineKey: "cmt_abc" })),
    ).toThrow("unsupported stdin credential payload type");
  });
});
