import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveDefaultAttachmentDownloadPath,
  resolvePrivateAttachmentDownloadBaseDir,
} from "./cli-message-commands.js";
import { contentTypeFromFilename } from "./cli-runtime.js";
import { main, setApiForTesting } from "./index.js";
import { createProxyServerApi } from "./proxy-server-api.js";
import * as videoUpload from "./video-upload.js";
import type { ServerApi } from "../server/contract.js";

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

describe("Bot CLI video attachment upload", () => {
  const prevAgentId = process.env.ALOOK_AGENT_ID;
  afterEach(() => {
    vi.restoreAllMocks();
    setApiForTesting(null);
    if (prevAgentId === undefined) delete process.env.ALOOK_AGENT_ID;
    else process.env.ALOOK_AGENT_ID = prevAgentId;
  });

  async function runUploadCli(args: string[], api: Partial<ServerApi>): Promise<Record<string, unknown>> {
    setApiForTesting(api as ServerApi);
    let stdout = "";
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    try {
      await main(args);
    } finally {
      writeSpy.mockRestore();
      setApiForTesting(null);
    }
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  it("maps media extensions to proper MIME types and guards dotless or prototype filenames", () => {
    expect(contentTypeFromFilename("demo.mp4")).toBe("video/mp4");
    expect(contentTypeFromFilename("clip.MOV")).toBe("video/quicktime");
    expect(contentTypeFromFilename("screen.webm")).toBe("video/webm");
    expect(contentTypeFromFilename("voice.mp3")).toBe("audio/mpeg");
    expect(contentTypeFromFilename("mp4")).toBe("application/octet-stream");
    expect(contentTypeFromFilename("report.constructor")).toBe("application/octet-stream");
    expect(contentTypeFromFilename("data.__proto__")).toBe("application/octet-stream");
  });

  it("forwards prepared faststart bytes, dims, and thumbnail on CLI upload and fails open on empty prep", async () => {
    process.env.ALOOK_AGENT_ID = "bot_vid";
    const root = makeTmpRoot();
    const mp4Path = path.join(root, "demo.mp4");
    const rawBytes = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4]);
    const relocatedBytes = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 9, 8, 7, 6]);
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    fs.writeFileSync(mp4Path, rawBytes);

    const prepSpy = vi.spyOn(videoUpload, "prepareCommunityVideoUpload").mockResolvedValueOnce({
      data: relocatedBytes,
      faststartRelocated: true,
      width: 1280,
      height: 720,
      thumbnail: thumbBytes,
    });
    const uploadSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => ({
      id: "att_vid_1",
      filename: req.file.filename,
      contentType: req.file.contentType ?? "application/octet-stream",
      size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
      hasThumbnail: Boolean(req.thumbnail),
    }));

    const out = await runUploadCli(["message", "attachment", "upload", "--file", mp4Path], {
      attachmentUpload: uploadSpy,
    });
    expect(prepSpy).toHaveBeenCalledWith(expect.any(Uint8Array), "video/mp4", { filePath: mp4Path });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const req = uploadSpy.mock.calls[0]![0];
    expect(req.file.contentType).toBe("video/mp4");
    expect(req.file.data).toEqual(relocatedBytes);
    expect(req.width).toBe(1280);
    expect(req.height).toBe(720);
    expect(req.thumbnail).toEqual({
      data: thumbBytes,
      filename: "thumbnail.jpg",
      contentType: "image/jpeg",
    });
    expect(out).toMatchObject({ success: { id: "att_vid_1", contentType: "video/mp4", hasThumbnail: true } });

    const corruptPath = path.join(root, "corrupt.mp4");
    const corruptBytes = new Uint8Array([0, 1, 2, 3]);
    fs.writeFileSync(corruptPath, corruptBytes);
    prepSpy.mockResolvedValueOnce({ data: corruptBytes, faststartRelocated: false });
    const corruptOut = await runUploadCli(["message", "attachment", "upload", "--file", corruptPath], {
      attachmentUpload: uploadSpy,
    });
    const corruptReq = uploadSpy.mock.calls[1]![0];
    expect(corruptReq.width).toBeUndefined();
    expect(corruptReq.height).toBeUndefined();
    expect(corruptReq.thumbnail).toBeUndefined();
    expect(corruptOut).toMatchObject({ success: { hasThumbnail: false } });

    // Unexpected video-prep rejection must fail open and still upload original bytes.
    prepSpy.mockRejectedValueOnce(new Error("unexpected prep failure"));
    const failOpenOut = await runUploadCli(["message", "attachment", "upload", "--file", corruptPath], {
      attachmentUpload: uploadSpy,
    });
    const failOpenReq = uploadSpy.mock.calls[2]![0];
    expect(failOpenReq.file.data).toEqual(corruptBytes);
    expect(failOpenReq.width).toBeUndefined();
    expect(failOpenReq.height).toBeUndefined();
    expect(failOpenReq.thumbnail).toBeUndefined();
    expect(failOpenOut).toMatchObject({ success: { hasThumbnail: false } });

    // Prototype-key filename extensions must fall back to application/octet-stream without crashing.
    const protoPath = path.join(root, "report.constructor");
    fs.writeFileSync(protoPath, new Uint8Array([7, 8, 9]));
    const protoOut = await runUploadCli(["message", "attachment", "upload", "--file", protoPath], {
      attachmentUpload: uploadSpy,
    });
    expect(uploadSpy.mock.calls[3]![0].file.contentType).toBe("application/octet-stream");
    expect(protoOut).toMatchObject({ success: { contentType: "application/octet-stream", hasThumbnail: false } });
  });

  it("rejects non-regular/oversized files pre-read and retries 400 only on thumbnail rejection", async () => {
    process.env.ALOOK_AGENT_ID = "bot_vid";
    const root = makeTmpRoot();
    const uploadSpy = vi.fn();

    const dirOut = await runUploadCli(["message", "attachment", "upload", "--file", root], {
      attachmentUpload: uploadSpy,
    });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(dirOut).toMatchObject({ error: expect.stringContaining("must be a regular file") });

    const oversizedPath = path.join(root, "huge.bin");
    fs.writeFileSync(oversizedPath, Buffer.alloc(1));
    fs.truncateSync(oversizedPath, 25 * 1024 * 1024 + 1);
    const oversizedOut = await runUploadCli(["message", "attachment", "upload", "--file", oversizedPath], {
      attachmentUpload: uploadSpy,
    });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(oversizedOut).toMatchObject({ error: expect.stringContaining("file too large") });

    const mp4Path = path.join(root, "clip.mp4");
    const clipBytes = new Uint8Array([1, 2, 3, 4]);
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    fs.writeFileSync(mp4Path, clipBytes);
    vi.spyOn(videoUpload, "prepareCommunityVideoUpload").mockResolvedValue({
      data: clipBytes,
      faststartRelocated: false,
      width: 320,
      height: 180,
      thumbnail: thumbBytes,
    });

    // Thumbnail-rejection 400 retries once without thumbnail.
    const thumbRejectSpy = vi.fn(async (req: Parameters<ServerApi["attachmentUpload"]>[0]) => {
      if (req.thumbnail) throw Object.assign(new Error("thumbnail requires raster image"), { status: 400 });
      return {
        id: "att_vid_fallback",
        filename: req.file.filename,
        contentType: req.file.contentType ?? "video/mp4",
        size: req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size,
        hasThumbnail: false,
      };
    });
    const out = await runUploadCli(["message", "attachment", "upload", "--file", mp4Path], {
      attachmentUpload: thumbRejectSpy,
    });
    expect(thumbRejectSpy).toHaveBeenCalledTimes(2);
    expect(thumbRejectSpy.mock.calls[0]![0].thumbnail?.contentType).toBe("image/jpeg");
    expect(thumbRejectSpy.mock.calls[1]![0].thumbnail).toBeUndefined();
    expect(out).toMatchObject({ success: { id: "att_vid_fallback", hasThumbnail: false } });

    // Non-thumbnail 400 must NOT double-upload 25 MiB.
    const other400Spy = vi.fn(async () => {
      throw Object.assign(new Error("invalid target channel"), { status: 400 });
    });
    const other400Out = await runUploadCli(["message", "attachment", "upload", "--file", mp4Path], {
      attachmentUpload: other400Spy,
    });
    expect(other400Spy).toHaveBeenCalledTimes(1);
    expect(other400Out).toMatchObject({ error: "invalid target channel" });
  });
});
