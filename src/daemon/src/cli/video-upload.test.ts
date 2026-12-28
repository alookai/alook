import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseJpegDimensions } from "@alook/shared/community-meme";
import {
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
} from "@alook/shared/constants/community";
import { encodeRasterJpeg, encodeRasterPng } from "./raster-image.js";
import {
  defaultExecFileBuffer,
  prepareCommunityVideoUpload,
  type ExecFileBufferFn,
} from "./video-upload.js";

const tmpRoots: string[] = [];
const makeTmpDir = () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-video-upload-"));
  tmpRoots.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function hasSystemFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function makeNonFaststartMp4(width: number, height: number): Uint8Array {
  const box = (t: string, p: Uint8Array) => {
    const out = new Uint8Array(8 + p.byteLength);
    new DataView(out.buffer).setUint32(0, out.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = t.charCodeAt(i);
    out.set(p, 8);
    return out;
  };
  const cat = (...ps: Uint8Array[]) => Buffer.concat(ps);
  const ftyp = box("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d]));
  const mdat = box("mdat", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const stco = new Uint8Array(12);
  new DataView(stco.buffer).setUint32(4, 1, false);
  new DataView(stco.buffer).setUint32(8, ftyp.byteLength + 8, false);
  const tkhd = new Uint8Array(84);
  const tv = new DataView(tkhd.buffer);
  tkhd[3] = 1;
  tv.setInt32(40, 0x00010000, false);
  tv.setInt32(56, 0x00010000, false);
  tv.setUint32(76, width * 65536, false);
  tv.setUint32(80, height * 65536, false);
  const hdlr = new Uint8Array(16);
  for (let i = 0; i < 4; i++) hdlr[8 + i] = "vide".charCodeAt(i);
  const mdia = box("mdia", cat(box("hdlr", hdlr), box("minf", box("stbl", box("stco", stco)))));
  return new Uint8Array(cat(ftyp, mdat, box("moov", box("trak", cat(box("tkhd", tkhd), mdia)))));
}

function atomOrder(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names: string[] = [];
  for (let off = 0; off + 8 <= bytes.byteLength; ) {
    const size = view.getUint32(off, false);
    if (size < 8 || off + size > bytes.byteLength) break;
    names.push(String.fromCharCode(bytes[off + 4]!, bytes[off + 5]!, bytes[off + 6]!, bytes[off + 7]!));
    off += size;
  }
  return names;
}

const makePixels = (w: number, h: number) => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 0x20;
    data[i + 1] = 0x70;
    data[i + 2] = 0xc0;
    data[i + 3] = 0xff;
  }
  return { width: w, height: h, data };
};

describe("prepareCommunityVideoUpload", () => {
  it("passes non-video and unrecognized video containers through without invoking ffmpeg", async () => {
    const execMock = vi.fn<ExecFileBufferFn>();
    const raw = new Uint8Array([1, 2, 3]);
    expect(await prepareCommunityVideoUpload(raw, "application/pdf", {
      filePath: "/tmp/doc.pdf",
      execFileBuffer: execMock,
    })).toEqual({ data: raw, faststartRelocated: false });
    expect(await prepareCommunityVideoUpload(raw, "video/ogg", {
      filePath: "/tmp/clip.ogv",
      execFileBuffer: execMock,
    })).toEqual({ data: raw, faststartRelocated: false });
    expect(execMock).not.toHaveBeenCalled();
  });

  it("relocates moov and extracts tkhd dims even when ffmpeg is ENOENT", async () => {
    const mp4 = makeNonFaststartMp4(1280, 720);
    const enoent = Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
    const execMock = vi.fn<ExecFileBufferFn>().mockRejectedValue(enoent);

    const res = await prepareCommunityVideoUpload(mp4, "video/mp4", {
      filePath: "/tmp/clip.mp4",
      platform: "linux",
      execFileBuffer: execMock,
    });
    expect(res.faststartRelocated).toBe(true);
    expect(atomOrder(res.data)).toEqual(["ftyp", "moov", "mdat"]);
    expect(res.width).toBe(1280);
    expect(res.height).toBe(720);
    expect(res.thumbnail).toBeUndefined();
    expect(execMock.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["-protocol_whitelist", "file", "-f", "mov"]),
    );
  });

  it("retries frame-0 on -ss 0.1 failure, skips timeout retry, and re-encodes oversized JPEG", async () => {
    const jpeg = await encodeRasterJpeg(makePixels(320, 180), 75);
    const execRetry = vi.fn<ExecFileBufferFn>()
      .mockRejectedValueOnce(Object.assign(new Error("exit 234"), { code: 234 }))
      .mockResolvedValueOnce(jpeg);
    const res = await prepareCommunityVideoUpload(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), "video/webm", {
      filePath: "/tmp/short.webm",
      platform: "linux",
      execFileBuffer: execRetry,
    });
    expect(res.thumbnail).toBe(jpeg);
    expect(res.width).toBe(320);
    expect(res.height).toBe(180);
    expect(execRetry).toHaveBeenCalledTimes(2);
    expect(execRetry.mock.calls[0]![1]).toEqual(expect.arrayContaining(["-f", "matroska", "-ss", "0.1"]));
    expect(execRetry.mock.calls[1]![1]).not.toContain("-ss");

    // Killed/timed-out ffmpeg must NOT run a second 5s attempt.
    const execTimeout = vi.fn<ExecFileBufferFn>().mockRejectedValue(
      Object.assign(new Error("timed out"), { killed: true }),
    );
    expect(await prepareCommunityVideoUpload(new Uint8Array([0, 1]), "video/mp4", {
      filePath: "/tmp/slow.mp4",
      platform: "darwin",
      execFileBuffer: execTimeout,
    })).toEqual({ data: new Uint8Array([0, 1]), faststartRelocated: false });
    expect(execTimeout).toHaveBeenCalledTimes(1);

    // Oversized JPEG is re-encoded down to <= 720px and <= 256 KiB.
    const largeJpeg = await encodeRasterJpeg(makePixels(800, 450), 75);
    const resLarge = await prepareCommunityVideoUpload(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), "video/webm", {
      filePath: "/tmp/wide.webm",
      platform: "linux",
      execFileBuffer: vi.fn<ExecFileBufferFn>().mockResolvedValueOnce(largeJpeg),
    });
    const dims = parseJpegDimensions(resLarge.thumbnail!);
    expect(Math.max(dims!.width, dims!.height)).toBeLessThanOrEqual(MAX_ATTACHMENT_THUMBNAIL_EDGE_PX);
    expect(resLarge.thumbnail!.byteLength).toBeLessThanOrEqual(MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES);
  });

  it("falls back to macOS qlmanage on ENOENT, converts PNG to JPEG, and fails open cleanly on errors", async () => {
    const png = await encodeRasterPng(makePixels(480, 270));
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    let createdTmpDir: string | null = null;
    const execQl = vi.fn<ExecFileBufferFn>(async (cmd, args) => {
      if (cmd === "ffmpeg") throw enoent;
      expect(cmd).toBe("/usr/bin/qlmanage");
      const outDir = args[args.indexOf("-o") + 1]!;
      createdTmpDir = outDir;
      fs.writeFileSync(path.join(outDir, `${path.basename(args.at(-1)!)}.png`), png);
      return new Uint8Array();
    });

    const mp4 = makeNonFaststartMp4(1920, 1080);
    const res = await prepareCommunityVideoUpload(mp4, "video/quicktime", {
      filePath: "/tmp/recording.mov",
      platform: "darwin",
      execFileBuffer: execQl,
    });
    expect(res.faststartRelocated).toBe(true);
    expect(res.width).toBe(1920);
    expect(res.height).toBe(1080);
    expect(parseJpegDimensions(res.thumbnail!)).toEqual({ width: 480, height: 270 });
    expect(fs.existsSync(createdTmpDir!)).toBe(false);

    // Empty stdout, corrupt frame bytes, and failing/empty qlmanage all fail open cleanly.
    const raw = new Uint8Array([0, 1, 2, 3]);
    expect(await prepareCommunityVideoUpload(raw, "video/webm", {
      filePath: "/tmp/empty.webm",
      platform: "linux",
      execFileBuffer: vi.fn<ExecFileBufferFn>().mockResolvedValue(new Uint8Array()),
    })).toEqual({ data: raw, faststartRelocated: false });
    expect(await prepareCommunityVideoUpload(raw, "video/webm", {
      filePath: "/tmp/corrupt.webm",
      platform: "linux",
      execFileBuffer: vi.fn<ExecFileBufferFn>().mockResolvedValue(new Uint8Array([1, 2, 3])),
    })).toEqual({ data: raw, faststartRelocated: false });

    let failTmpDir: string | null = null;
    expect(await prepareCommunityVideoUpload(raw, "video/mp4", {
      filePath: "/tmp/fail.mp4",
      platform: "darwin",
      execFileBuffer: vi.fn<ExecFileBufferFn>(async (cmd, args) => {
        if (cmd === "ffmpeg") throw enoent;
        failTmpDir = args[args.indexOf("-o") + 1]!;
        throw new Error("qlmanage boom");
      }),
    })).toEqual({ data: raw, faststartRelocated: false });
    expect(fs.existsSync(failTmpDir!)).toBe(false);

    expect(await prepareCommunityVideoUpload(raw, "video/mp4", {
      filePath: "/tmp/empty-ql.mp4",
      platform: "darwin",
      execFileBuffer: vi.fn<ExecFileBufferFn>(async (cmd, args) => {
        if (cmd === "ffmpeg") throw enoent;
        const outDir = args[args.indexOf("-o") + 1]!;
        fs.writeFileSync(path.join(outDir, `${path.basename(args.at(-1)!)}.png`), new Uint8Array());
        return new Uint8Array();
      }),
    })).toEqual({ data: raw, faststartRelocated: false });

    // macOS qlmanage must NOT be invoked for video/webm (QuickLook has no WebM decoder and hangs).
    const execWebmDarwin = vi.fn<ExecFileBufferFn>().mockRejectedValue(enoent);
    expect(await prepareCommunityVideoUpload(raw, "video/webm", {
      filePath: "/tmp/clip.webm",
      platform: "darwin",
      execFileBuffer: execWebmDarwin,
    })).toEqual({ data: raw, faststartRelocated: false });
    expect(execWebmDarwin).toHaveBeenCalledTimes(1);
    expect(execWebmDarwin.mock.calls[0]![0]).toBe("ffmpeg");

    // Failing mkdtemp inside qlmanage fallback must fail open without throwing or calling fs.rm.
    const mkdtempSpy = vi.spyOn(fsPromises, "mkdtemp").mockRejectedValueOnce(new Error("ENOSPC"));
    const rmSpy = vi.spyOn(fsPromises, "rm");
    expect(await prepareCommunityVideoUpload(raw, "video/mp4", {
      filePath: "/tmp/no-tmp.mp4",
      platform: "darwin",
      execFileBuffer: vi.fn<ExecFileBufferFn>().mockRejectedValue(enoent),
    })).toEqual({ data: raw, faststartRelocated: false });
    expect(mkdtempSpy).toHaveBeenCalledTimes(1);
    expect(rmSpy).not.toHaveBeenCalled();
  });

  it("executes defaultExecFileBuffer cleanly for stdout and non-zero exits without external ffmpeg", async () => {
    const out = await defaultExecFileBuffer(process.execPath, ["-e", "process.stdout.write('ok')"], 5_000);
    expect(Buffer.from(out).toString("utf8")).toBe("ok");
    await expect(
      defaultExecFileBuffer(process.execPath, ["-e", "process.exit(2)"], 5_000),
    ).rejects.toThrow();
  });

  it.skipIf(!hasSystemFfmpeg())(
    "blocks ffconcat local-file exfiltration via locked demuxer and protocol whitelist",
    async () => {
      const dir = makeTmpDir();
      const secretPngPath = path.join(dir, "secret.png");
      fs.writeFileSync(secretPngPath, await encodeRasterPng(makePixels(64, 64)));
      const evilMp4Path = path.join(dir, "evil.mp4");
      const evilPayload = Buffer.from(`ffconcat version 1.0\nfile '${secretPngPath}'\n`, "utf8");
      fs.writeFileSync(evilMp4Path, evilPayload);

      const evilRes = await prepareCommunityVideoUpload(new Uint8Array(evilPayload), "video/mp4", {
        filePath: evilMp4Path,
      });
      expect(evilRes.thumbnail).toBeUndefined();
      expect(evilRes.faststartRelocated).toBe(false);
    },
    30_000,
  );

  it.skipIf(!hasSystemFfmpeg())(
    "extracts faststart, dims, and JPEG thumbnail on normal and <0.1s real MP4s",
    async () => {
      const dir = makeTmpDir();
      const clipPath = path.join(dir, "real-clip.mp4");
      execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=navy:s=320x180:d=0.4",
        "-c:v", "mpeg4", "-pix_fmt", "yuv420p", clipPath,
      ], { stdio: "ignore" });
      const bytes = new Uint8Array(fs.readFileSync(clipPath));
      expect(atomOrder(bytes).indexOf("moov")).toBeGreaterThan(atomOrder(bytes).indexOf("mdat"));
      const prepared = await prepareCommunityVideoUpload(bytes, "video/mp4", { filePath: clipPath });
      expect(prepared.faststartRelocated).toBe(true);
      expect(atomOrder(prepared.data).indexOf("moov")).toBeLessThan(atomOrder(prepared.data).indexOf("mdat"));
      expect(prepared.width).toBe(320);
      expect(prepared.height).toBe(180);
      expect(parseJpegDimensions(prepared.thumbnail!)).toEqual({ width: 320, height: 180 });

      const shortPath = path.join(dir, "short-40ms.mp4");
      execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=red:s=160x120:d=0.04",
        "-c:v", "mpeg4", "-pix_fmt", "yuv420p", shortPath,
      ], { stdio: "ignore" });
      const shortPrepared = await prepareCommunityVideoUpload(
        new Uint8Array(fs.readFileSync(shortPath)),
        "video/mp4",
        { filePath: shortPath },
      );
      expect(shortPrepared.width).toBe(160);
      expect(shortPrepared.height).toBe(120);
      expect(parseJpegDimensions(shortPrepared.thumbnail!)).toEqual({ width: 160, height: 120 });
    },
    30_000,
  );
});
