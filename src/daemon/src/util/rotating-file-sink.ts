/**
 * A tiny size-capped, rotating append sink — the bounded backing for the
 * default-on FSM transition trace.
 *
 * WHY net-new: the daemon has no rotation utility (recon-confirmed), and the
 * raw `appendFileSync` sink the trace shipped with (createDaemon.ts) is
 * UNBOUNDED — ~15MB/4h, only grows. That's fine for an opt-in deep-dive
 * (`ALOOK_FSM_TRACE`), but the whole point of E1 is to make the trace DEFAULT
 * ON so we're never blind to a wedge again — and a default that silently fills
 * the disk is a bug, not a feature. This sink caps total on-disk bytes.
 *
 * DESIGN — a 2-file ring (active + `.1`):
 *   - append lines to `<path>`;
 *   - when `<path>` would exceed `maxBytes`, rotate: `rename(<path> → <path>.1)`
 *     (overwriting any previous `.1`), then start a fresh empty `<path>`.
 *   - so on-disk total is bounded by ~2×maxBytes, and we always retain at least
 *     the last `maxBytes` of history (usually ~2×) — enough to hold the last
 *     wedge's FSM trail.
 *
 * Everything is best-effort: a sink must NEVER break the daemon, so every fs
 * call is wrapped and failures are swallowed (same contract as the old inline
 * try/catch). Synchronous fs mirrors the existing sink — the write is off the
 * FSM hot path (it runs in the onFsmTransition callback, after the reduce), and
 * keeping it sync avoids interleaving/ordering hazards a per-line async write
 * would add.
 */
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";

export interface RotatingFileSnapshot {
  files: Array<{ path: string; fd: number; size: number }>;
  close(): void;
}

export interface RotatingFileSink {
  /** Tightens every existing generation before a caller starts using the sink. */
  secure(): boolean;
  /** Append one already-serialized line (a trailing newline is added). */
  write(line: string): void;
  /** Opens rotated then active synchronously and pins each generation's size. */
  openSnapshot(): RotatingFileSnapshot;
  /** Seals the sink so subsequent writes and snapshots become no-ops. */
  close(): void;
}

export interface RotatingFileSinkOptions {
  /** Enforced before appending to an existing active generation. */
  mode?: number;
  /** Rotate before a write that would make the active generation exceed maxBytes. */
  hardMaxBytes?: boolean;
  /** Best-effort observability for callers that need to surface sink failure. */
  onError?: (info: { operation: "stat" | "rotate" | "append" | "chmod" | "oversize" | "oversize_generation" | "unsafe_generation" | "snapshot"; error: unknown }) => void;
}

const errCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;

const lstatIfExists = (filePath: string): Stats | null => {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (errCode(error) === "ENOENT") return null;
    throw error;
  }
};

const writeAll = (fd: number, buf: Buffer): void => {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error("short write on rotating file sink");
    offset += written;
  }
};

/**
 * @param path      active file path; rotated file is `${path}.1`.
 * @param maxBytes  rotate once the active file reaches/exceeds this. Total
 *                  on-disk ≈ 2×maxBytes. Must be > 0; non-positive disables
 *                  rotation (unbounded) — callers that want a cap must pass > 0.
 *                  hardMaxBytes callers must reject a serialized line larger
 *                  than maxBytes before calling write.
 */
export function createRotatingFileSink(
  path: string,
  maxBytes: number,
  opts: RotatingFileSinkOptions = {},
): RotatingFileSink {
  const report = (operation: "stat" | "rotate" | "append" | "chmod" | "oversize" | "oversize_generation" | "unsafe_generation" | "snapshot", error: unknown): void => {
    try {
      opts.onError?.({ operation, error });
    } catch {
      /* a diagnostic callback cannot break the sink */
    }
  };

  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlock = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  const isWin32 = process.platform === "win32";
  const strictMode = opts.mode !== undefined || Boolean(opts.hardMaxBytes);

  let closed = false;
  let securedOnce = false;

  const closeFd = (fd: number): void => { try { closeSync(fd); } catch { /* best-effort */ } };
  const rejectUnsafe = (error?: unknown): "failed" => {
    report("unsafe_generation", error ?? new Error("log generation is not a regular file"));
    return "failed";
  };
  const hardenMode = (fd: number | null, filePath: string): boolean => {
    if (opts.mode === undefined) return true;
    try {
      if (isWin32 || fd === null) chmodSync(filePath, opts.mode);
      else fchmodSync(fd, opts.mode);
      return true;
    } catch (error) {
      report("chmod", error);
      return false;
    }
  };
  const removeOversize = (filePath: string): boolean => {
    try { unlinkSync(filePath); } catch (error) { report("oversize_generation", error); return false; }
    report("oversize_generation", new Error(`removed generation larger than ${maxBytes} bytes`));
    return true;
  };

  const secureGeneration = (filePath: string): "missing" | "ready" | "failed" => {
    let stat: Stats | null;
    try { stat = lstatIfExists(filePath); } catch (error) { report("chmod", error); return "failed"; }
    if (!stat) return "missing";
    if (!stat.isFile()) return strictMode ? rejectUnsafe() : "ready";
    if (opts.mode !== undefined && (isWin32 || (stat.mode & 0o777) !== opts.mode)) {
      if (isWin32) {
        if (!hardenMode(null, filePath)) return "failed";
      } else {
        let fd: number | null = null;
        try {
          fd = openSync(filePath, constants.O_RDONLY | noFollow | nonBlock);
          const fdStat = fstatSync(fd);
          if (!fdStat.isFile()) return rejectUnsafe();
          if ((fdStat.mode & 0o777) !== opts.mode && !hardenMode(fd, filePath)) return "failed";
          stat = fdStat;
        } catch (error) {
          const code = errCode(error);
          if (code === "ENOENT") return "missing";
          if (code === "ELOOP" || code === "ENXIO") return rejectUnsafe(error);
          if (code === "EACCES" && fd === null) {
            try {
              const recheck = lstatIfExists(filePath);
              if (!recheck) return "missing";
              if (!recheck.isFile()) return rejectUnsafe();
              if (!hardenMode(null, filePath)) return "failed";
              stat = recheck;
            } catch (recheckError) { report("chmod", recheckError); return "failed"; }
          } else { report("chmod", error); return "failed"; }
        } finally {
          if (fd !== null) closeFd(fd);
        }
      }
    }
    if (opts.hardMaxBytes && maxBytes > 0 && stat.size > maxBytes) {
      return removeOversize(filePath) ? "missing" : "failed";
    }
    return "ready";
  };

  const openForAppend = (): { fd: number; stat: Stats } | null => {
    if (strictMode && noFollow === 0) {
      const pre = lstatIfExists(path);
      if (pre && !pre.isFile()) { rejectUnsafe(); return null; }
    }
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow | nonBlock;
    let fd: number;
    try {
      fd = opts.mode === undefined ? openSync(path, flags) : openSync(path, flags, opts.mode);
    } catch (error) {
      const code = errCode(error);
      if (strictMode && (code === "ELOOP" || code === "EISDIR" || code === "ENXIO")) {
        rejectUnsafe(error);
        return null;
      }
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        if (strictMode) { closeFd(fd); rejectUnsafe(); return null; }
        throw new Error("log generation is not a regular file");
      }
      const needsMode = opts.mode !== undefined
        && (isWin32 ? stat.size === 0 : (stat.mode & 0o777) !== opts.mode);
      if (needsMode && !hardenMode(isWin32 ? null : fd, path)) {
        closeFd(fd);
        return null;
      }
      return { fd, stat };
    } catch (error) {
      closeFd(fd);
      throw error;
    }
  };

  const rotate = (): boolean => {
    try {
      renameSync(path, `${path}.1`);
      if (opts.mode !== undefined && isWin32) chmodSync(`${path}.1`, opts.mode);
      return true;
    } catch (error) {
      report("rotate", error);
      return false;
    }
  };

  const sink: RotatingFileSink = {
    secure(): boolean {
      if (closed) return false;
      const ok = secureGeneration(`${path}.1`) !== "failed" && secureGeneration(path) !== "failed";
      if (ok) securedOnce = true;
      return ok;
    },
    write(line: string): void {
      if (closed) return;
      let opened: { fd: number; stat: Stats } | null = null;
      const closeOpened = (): void => {
        if (!opened) return;
        closeFd(opened.fd);
        opened = null;
      };
      try {
        if (!securedOnce && !sink.secure()) return;
        const buf = Buffer.from(line + "\n", "utf8");
        const serializedBytes = buf.byteLength;
        if (opts.hardMaxBytes && maxBytes > 0 && serializedBytes > maxBytes) {
          report("oversize", new Error(`record exceeds ${maxBytes} bytes`));
          return;
        }
        opened = openForAppend();
        if (!opened) return;
        if (opts.hardMaxBytes && maxBytes > 0 && opened.stat.size > maxBytes) {
          closeOpened();
          if (!removeOversize(path)) return;
          opened = openForAppend();
          if (!opened) return;
          if (opened.stat.size > maxBytes) {
            report("oversize_generation", new Error(`generation remains larger than ${maxBytes} bytes`));
            return;
          }
        }
        const currentBytes = opened.stat.size;
        const shouldRotate = maxBytes > 0 && (opts.hardMaxBytes
          ? currentBytes > 0 && currentBytes + serializedBytes > maxBytes
          : currentBytes >= maxBytes);
        if (shouldRotate) {
          if (secureGeneration(`${path}.1`) === "failed") return;
          closeOpened();
          if (!rotate() && opts.hardMaxBytes) return;
          opened = openForAppend();
          if (!opened) return;
        }
        writeAll(opened.fd, buf);
      } catch (error) {
        report("append", error);
        /* never let tracing break the daemon */
      } finally {
        if (opened) closeFd(opened.fd);
      }
    },
    openSnapshot(): RotatingFileSnapshot {
      if (closed) return { files: [], close: () => {} };
      const files: RotatingFileSnapshot["files"] = [];
      try {
        for (const candidate of [`${path}.1`, path]) {
          if (secureGeneration(candidate) !== "ready") continue;
          const fd = openSync(candidate, constants.O_RDONLY | noFollow | nonBlock);
          try {
            const stat = fstatSync(fd);
            if (!stat.isFile()) throw new Error("snapshot source is not a regular file");
            files.push({ path: candidate, fd, size: stat.size });
          } catch (error) {
            closeFd(fd);
            throw error;
          }
        }
      } catch (error) {
        for (const file of files) closeFd(file.fd);
        report("snapshot", error);
        return { files: [], close: () => {} };
      }
      let snapshotClosed = false;
      return {
        files,
        close(): void {
          if (snapshotClosed) return;
          snapshotClosed = true;
          for (const file of files) closeFd(file.fd);
        },
      };
    },
    close(): void {
      closed = true;
    },
  };
  return sink;
}
