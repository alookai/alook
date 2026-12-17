import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveDefaultAttachmentDownloadPath,
  resolvePrivateAttachmentDownloadBaseDir,
} from "./cli-message-commands.js";
import { createProxyServerApi } from "./proxy-server-api.js";

const tmpRoots: string[] = [];
function makeTmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-dl-sec-"));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

describe("resolvePrivateAttachmentDownloadBaseDir & proxy attachment download hardening", () => {
  it("creates a private 0700 downloads dir under ALOOK_DATA_DIR and rejects symlinks", async () => {
    const root = makeTmpRoot();
    const dir = await resolvePrivateAttachmentDownloadBaseDir({ ALOOK_DATA_DIR: root });
    expect(dir).toBe(path.resolve(root, "downloads"));
    if (process.platform !== "win32") {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }

    const symRoot = makeTmpRoot();
    const realTarget = path.join(symRoot, "outside");
    fs.mkdirSync(realTarget, { mode: 0o700 });
    fs.symlinkSync(realTarget, path.join(symRoot, "downloads"), "dir");
    await expect(resolvePrivateAttachmentDownloadBaseDir({ ALOOK_DATA_DIR: symRoot }))
      .rejects.toThrow(/refusing symlinked/i);
  });

  it("writes downloaded attachment with 0600 mode and rejects symlinked destination file", async () => {
    const root = makeTmpRoot();
    const fakeFetch: typeof fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "x-alook-filename": "secret.bin",
      },
    });
    const api = createProxyServerApi({ proxyUrl: "http://127.0.0.1:9", voucher: "vch_test", fetchImpl: fakeFetch });

    const dest = path.join(root, "sub", "file");
    await api.attachmentDownload({ agentId: "bot_1", id: "att_1", destPath: dest });
    expect(fs.readFileSync(dest)).toEqual(Buffer.from([1, 2, 3, 4]));
    if (process.platform !== "win32") {
      expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
    }

    const victim = path.join(root, "victim.txt");
    fs.writeFileSync(victim, "keep");
    const symDest = path.join(root, "sub", "link-dest");
    fs.symlinkSync(victim, symDest);
    await expect(api.attachmentDownload({ agentId: "bot_1", id: "att_1", destPath: symDest }))
      .rejects.toThrow(/refusing symlinked destination file/i);
    expect(fs.readFileSync(victim, "utf8")).toBe("keep");

    // Explicit --out inside a symlinked parent directory (e.g. macOS /tmp -> /private/tmp) succeeds
    const realParent = path.join(root, "real-parent");
    fs.mkdirSync(realParent, { mode: 0o700 });
    const symlinkParent = path.join(root, "symlink-parent");
    fs.symlinkSync(realParent, symlinkParent, "dir");
    const outInSymlinkParent = path.join(symlinkParent, "spec.bin");
    await api.attachmentDownload({ agentId: "bot_1", id: "att_2", destPath: outInSymlinkParent });
    expect(fs.readFileSync(path.join(realParent, "spec.bin"))).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});
