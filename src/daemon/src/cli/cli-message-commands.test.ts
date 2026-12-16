import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDefaultAttachmentDownloadPath } from "./cli-message-commands.js";

describe("resolveDefaultAttachmentDownloadPath (RedTeam P2-C)", () => {
  it("resolves safe agent and attachment IDs inside alook-attachments", async () => {
    const base = tmpdir();
    const resolved = await resolveDefaultAttachmentDownloadPath(base, "bot_1", "att_123");
    expect(resolved).toBe(path.resolve(base, "alook-attachments", "bot_1", "att_123", "file"));
  });

  it("rejects path traversal and separator characters in agent or id segments", async () => {
    const base = tmpdir();
    for (const badId of ["../../etc/cron", "../escape", "a/b", "a\\b", ".", "..", "id\0null"]) {
      await expect(resolveDefaultAttachmentDownloadPath(base, "bot_1", badId)).rejects.toThrow(/invalid id/i);
    }
    for (const badAgent of ["../../etc", "../escape", "a/b", "a\\b", ".", "..", "bot\0x"]) {
      await expect(resolveDefaultAttachmentDownloadPath(base, badAgent, "att_1")).rejects.toThrow(/invalid agent/i);
    }
  });
});
