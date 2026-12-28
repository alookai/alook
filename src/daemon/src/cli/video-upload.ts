import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { parseJpegDimensions } from "@alook/shared/community-meme";
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
} from "@alook/shared/constants/community";
import { extractMp4Dimensions, relocateMp4MoovToFront } from "@alook/shared/mp4-faststart";
import { encodeBoundedJpegThumbnail } from "./image-thumbnail.js";

const ISOBMFF_VIDEO_TYPES = new Set(["video/mp4", "video/quicktime"]);
const FFMPEG_INPUT_FORMAT: Readonly<Record<string, string>> = {
  "video/mp4": "mov",
  "video/quicktime": "mov",
  "video/webm": "matroska",
};
const DEFAULT_THUMBNAIL_TIMEOUT_MS = 5_000;
const MAX_EXTRACTOR_STDOUT_BYTES = 4 * 1024 * 1024;
const FFMPEG_SCALE_FILTER =
  `scale='min(${MAX_ATTACHMENT_THUMBNAIL_EDGE_PX},iw)':'min(${MAX_ATTACHMENT_THUMBNAIL_EDGE_PX},ih)':`
  + "force_original_aspect_ratio=decrease";

export type ExecFileBufferFn = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<Uint8Array>;

export type CommunityVideoUploadPreparation = {
  data: Uint8Array;
  faststartRelocated: boolean;
  thumbnail?: Uint8Array;
  width?: number;
  height?: number;
};

export type PrepareCommunityVideoUploadOptions = {
  filePath?: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  execFileBuffer?: ExecFileBufferFn;
};

export function defaultExecFileBuffer(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        encoding: "buffer",
        maxBuffer: MAX_EXTRACTOR_STDOUT_BYTES,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        env: sanitizeChildEnv(process.env),
      },
      (err, stdout) => (err ? reject(err) : resolve(new Uint8Array(stdout))),
    );
  });
}

function isCommandNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
}

function isTimeoutOrKilled(err: unknown): boolean {
  return Boolean(
    err
    && typeof err === "object"
    && ((err as { killed?: boolean }).killed === true || (err as NodeJS.ErrnoException).code === "ETIMEDOUT"),
  );
}

function buildFfmpegArgs(inputPath: string, inputFormat: string, seekSec?: string): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    // Lock protocol and container demuxer to prevent ffconcat/playlist local-file exfiltration.
    "-protocol_whitelist", "file",
    ...(seekSec ? ["-ss", seekSec] : []),
    "-f", inputFormat, "-i", inputPath,
    "-frames:v", "1", "-vf", FFMPEG_SCALE_FILTER,
    "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "pipe:1",
  ];
}

async function extractFrameWithFfmpeg(
  resolvedPath: string,
  inputFormat: string,
  execFn: ExecFileBufferFn,
  timeoutMs: number,
): Promise<Uint8Array | "not_found" | null> {
  for (const seekSec of ["0.1", undefined]) {
    try {
      const out = await execFn("ffmpeg", buildFfmpegArgs(resolvedPath, inputFormat, seekSec), timeoutMs);
      if (out.byteLength > 0) return out;
    } catch (err) {
      if (isCommandNotFound(err)) return "not_found";
      if (seekSec !== undefined && !isTimeoutOrKilled(err)) continue;
      return null;
    }
  }
  return null;
}

async function extractFrameWithQlmanage(
  resolvedPath: string,
  execFn: ExecFileBufferFn,
  timeoutMs: number,
): Promise<Uint8Array | null> {
  let tmpDir: string | undefined;
  try {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "alook-vthumb-"));
    await execFn(
      "/usr/bin/qlmanage",
      ["-t", "-s", String(MAX_ATTACHMENT_THUMBNAIL_EDGE_PX), "-o", tmpDir, resolvedPath],
      timeoutMs,
    );
    const buf = await fs.readFile(path.join(tmpDir, `${path.basename(resolvedPath)}.png`));
    return buf.byteLength > 0 ? new Uint8Array(buf) : null;
  } catch {
    return null;
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function extractVideoThumbnail(
  filePath: string,
  contentType: string,
  execFn: ExecFileBufferFn,
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<{ thumbnail: Uint8Array; width: number; height: number } | null> {
  const inputFormat = FFMPEG_INPUT_FORMAT[contentType];
  if (!inputFormat) return null;
  const resolvedPath = path.resolve(filePath);
  const ffmpeg = await extractFrameWithFfmpeg(resolvedPath, inputFormat, execFn, timeoutMs);
  const rawBytes = ffmpeg === "not_found"
    ? (platform === "darwin" && ISOBMFF_VIDEO_TYPES.has(contentType)
      ? await extractFrameWithQlmanage(resolvedPath, execFn, timeoutMs)
      : null)
    : ffmpeg;
  if (!rawBytes || rawBytes.byteLength === 0) return null;

  const jpegDims = parseJpegDimensions(rawBytes);
  if (
    jpegDims
    && rawBytes.byteLength <= MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES
    && Math.max(jpegDims.width, jpegDims.height) <= MAX_ATTACHMENT_THUMBNAIL_EDGE_PX
  ) {
    return { thumbnail: rawBytes, width: jpegDims.width, height: jpegDims.height };
  }
  return encodeBoundedJpegThumbnail(rawBytes);
}

/**
 * Prepares a Bot CLI video upload: pure-JS MP4/MOV/M4V `moov` relocation and
 * `tkhd` dimension extraction (`<= 25 MiB`, fail-open), plus opportunistic
 * bounded JPEG thumbnail extraction via installed `ffmpeg` (locked demuxer and
 * `file` protocol whitelist) or macOS `/usr/bin/qlmanage` on `ENOENT`.
 */
export async function prepareCommunityVideoUpload(
  bytes: Uint8Array,
  contentType: string,
  options?: PrepareCommunityVideoUploadOptions,
): Promise<CommunityVideoUploadPreparation> {
  if (!contentType.startsWith("video/")) {
    return { data: bytes, faststartRelocated: false };
  }

  let data = bytes;
  let faststartRelocated = false;
  let width: number | undefined;
  let height: number | undefined;

  if (ISOBMFF_VIDEO_TYPES.has(contentType) && bytes.byteLength <= MAX_ATTACHMENT_SIZE_BYTES) {
    const res = relocateMp4MoovToFront(bytes);
    if (res.relocated) {
      data = res.bytes;
      faststartRelocated = true;
    }
    const dims = extractMp4Dimensions(data);
    if (dims) {
      width = dims.width;
      height = dims.height;
    }
  }

  let thumbnail: Uint8Array | undefined;
  if (options?.filePath) {
    const extracted = await extractVideoThumbnail(
      options.filePath,
      contentType,
      options.execFileBuffer ?? defaultExecFileBuffer,
      options.platform ?? process.platform,
      options.timeoutMs ?? DEFAULT_THUMBNAIL_TIMEOUT_MS,
    );
    if (extracted) {
      thumbnail = extracted.thumbnail;
      if (width === undefined) {
        width = extracted.width;
        height = extracted.height;
      }
    }
  }

  return {
    data,
    faststartRelocated,
    ...(thumbnail ? { thumbnail } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}
