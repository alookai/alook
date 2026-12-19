import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WORK_BRANCH_MAX_LENGTH, WORK_CWD_MAX_LENGTH, WORK_ERROR_MAX_LENGTH, truncateUtf8, type WorkDirEntry } from "@alook/shared/community-cli-contract";

export interface WorkCwdCheckResult {
  ok: boolean; exists: boolean; isGitRepo: boolean; resolvedPath: string | null; gitBranch: string | null; error?: string;
}

export interface WorkListDirsResult {
  ok: boolean;
  baseDir: string;
  entries: WorkDirEntry[];
  error?: string;
}

const WORK_LIST_DIRS_MAX_ENTRIES = 20;
const WORK_LIST_DIRS_MAX_SCAN = 200;
const WORK_LIST_DIRS_GIT_CONCURRENCY = 16;
const MAX_GIT_META_BYTES = 4096;

function parseGitHeadContent(head: string): string | null {
  if (!head) return null;
  if (head.startsWith("ref:")) {
    const ref = head.slice(4).trim();
    const name = ref.startsWith("refs/heads/") ? ref.slice(11) : ref;
    return name ? truncateUtf8(name, WORK_BRANCH_MAX_LENGTH) : null;
  }
  return /^[0-9a-f]{7,64}$/i.test(head) ? head.slice(0, 7) : null;
}

function parseListDirsPrefix(rawPrefix: string): { parent: string; partial: string; baseDir: string } {
  const normalized = rawPrefix.trim().replace(/^～(?=$|[\\/])/, "~");
  let parent: string;
  let partial: string;
  if (!normalized || normalized === "~") {
    parent = path.resolve(os.homedir());
    partial = "";
  } else if (normalized.endsWith("/") || normalized.endsWith("\\")) {
    parent = path.resolve(expandHomePath(normalized));
    partial = "";
  } else {
    const lastSep = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
    if (lastSep >= 0) {
      parent = path.resolve(expandHomePath(normalized.slice(0, lastSep + 1)));
      partial = normalized.slice(lastSep + 1);
    } else {
      const expanded = expandHomePath(normalized);
      parent = path.resolve(path.dirname(expanded));
      partial = path.basename(expanded);
    }
  }
  return { parent, partial, baseDir: truncateUtf8(formatHomeShorthand(parent), WORK_CWD_MAX_LENGTH) };
}

function sortWorkDirEntries(matched: WorkDirEntry[]): WorkDirEntry[] {
  matched.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return matched.slice(0, WORK_LIST_DIRS_MAX_ENTRIES);
}

function formatHomeShorthand(absPath: string): string {
  const home = path.resolve(os.homedir());
  const resolved = path.resolve(absPath);
  if (resolved === home) return "~";
  const homePrefix = home.endsWith(path.sep) ? home : `${home}${path.sep}`;
  if (resolved.startsWith(homePrefix)) {
    const rel = resolved.slice(homePrefix.length).split(path.sep).join("/");
    return `~/${rel}`;
  }
  return resolved;
}

export function expandHomePath(rawPath: string): string {
  const t = rawPath.trim().replace(/^～(?=$|[\\/])/, "~");
  if (t === "~") return os.homedir();
  return t.startsWith("~/") || t.startsWith("~\\") ? path.join(os.homedir(), t.slice(2)) : t;
}

async function readBoundedRegularFile(filePath: string, maxBytes = MAX_GIT_META_BYTES): Promise<string | null> {
  const lst = await fsp.lstat(filePath);
  if (!lst.isFile() || lst.size > maxBytes) return null;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fh = await fsp.open(filePath, openFlags);
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || fst.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return null;
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function readGitHeadBranch(gitDir: string): Promise<string | null> {
  try {
    const content = await readBoundedRegularFile(path.join(gitDir, "HEAD"));
    return content !== null ? parseGitHeadContent(content.trim()) : null;
  } catch { return null; }
}

export async function readGitInfo(startDir: string): Promise<{ isGitRepo: boolean; gitBranch: string | null }> {
  for (let cur = startDir, depth = 0; depth < 32; depth += 1) {
    const dotGit = path.join(cur, ".git");
    try {
      const st = await fsp.lstat(dotGit);
      if (st.isSymbolicLink()) return { isGitRepo: false, gitBranch: null };
      if (st.isDirectory()) return { isGitRepo: true, gitBranch: await readGitHeadBranch(dotGit) };
      if (st.isFile()) {
        const content = await readBoundedRegularFile(dotGit);
        if (content === null) return { isGitRepo: false, gitBranch: null };
        const m = /^gitdir:\s*(.+)$/i.exec(content.trim());
        return { isGitRepo: true, gitBranch: m?.[1] ? await readGitHeadBranch(path.resolve(cur, m[1].trim())) : null };
      }
      return { isGitRepo: false, gitBranch: null };
    } catch { /* walk up */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { isGitRepo: false, gitBranch: null };
}

export async function checkWorkCwd(rawCwd: string): Promise<WorkCwdCheckResult> {
  const fail = (exists: boolean, error: string): WorkCwdCheckResult =>
    ({ ok: false, exists, isGitRepo: false, resolvedPath: null, gitBranch: null, error: truncateUtf8(error, WORK_ERROR_MAX_LENGTH) });
  if (/[\u0000-\u001f\u007f]/.test(rawCwd)) {
    return fail(false, "Directory path contains invalid control characters");
  }
  const expanded = expandHomePath(rawCwd);
  if (!expanded) return fail(false, "Directory path is empty");
  const abs = path.resolve(expanded);
  try {
    if (!(await fsp.stat(abs)).isDirectory()) return fail(true, "Path exists but is not a directory");
    const resolvedPath = await fsp.realpath(abs);
    if (resolvedPath.length > WORK_CWD_MAX_LENGTH) return fail(true, `Resolved directory path exceeds ${WORK_CWD_MAX_LENGTH} characters`);
    return { ok: true, exists: true, resolvedPath, ...(await readGitInfo(resolvedPath)) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return fail(code !== "ENOENT" && code !== "ENOTDIR" && code !== "ERR_INVALID_ARG_VALUE", code === "ENOENT" ? `Directory does not exist: ${rawCwd}` : err instanceof Error ? err.message : "Failed to inspect directory");
  }
}

export async function listWorkDirs(
  rawPrefix: string,
  deps?: { opendir?: typeof fsp.opendir },
): Promise<WorkListDirsResult> {
  const { parent, partial, baseDir } = parseListDirsPrefix(rawPrefix);
  const openDir = deps?.opendir ?? fsp.opendir;
  let dirHandle: fs.Dir;
  try {
    dirHandle = await openDir(parent);
  } catch {
    return { ok: true, baseDir, entries: [] };
  }
  const showDotfiles = partial.startsWith(".");
  const partialLower = partial.toLowerCase();
  const candidates: Array<{ name: string; fullPath: string; displayPath: string }> = [];
  const MAX_TOTAL_DIRENTS = 2_000;
  let scanned = 0;
  try {
    while (scanned < MAX_TOTAL_DIRENTS && candidates.length < WORK_LIST_DIRS_MAX_SCAN) {
      const dirent = await dirHandle.read();
      if (!dirent) break;
      scanned += 1;
      const name = dirent.name;
      if (!showDotfiles && name.startsWith(".")) continue;
      if (partialLower && !name.toLowerCase().startsWith(partialLower)) continue;
      const fullPath = path.join(parent, name);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try { isDir = (await fsp.stat(fullPath)).isDirectory(); }
        catch { isDir = false; }
      }
      if (!isDir) continue;
      const displayPath = formatHomeShorthand(fullPath);
      if (displayPath.length > WORK_CWD_MAX_LENGTH) continue;
      candidates.push({ name: name.slice(0, 256), fullPath, displayPath });
    }
  } catch {
    // Return best-effort partial entries collected before read error.
  } finally {
    try { await dirHandle.close(); } catch { /* ignore */ }
  }
  const matched = new Array<WorkDirEntry>(candidates.length);
  let nextIdx = 0;
  const workerCount = Math.min(WORK_LIST_DIRS_GIT_CONCURRENCY, candidates.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < candidates.length) {
        const i = nextIdx++;
        const item = candidates[i]!;
        let isGitRepo = false;
        try {
          await fsp.access(path.join(item.fullPath, ".git"));
          isGitRepo = true;
        } catch { isGitRepo = false; }
        matched[i] = { name: item.name, path: item.displayPath, isGitRepo };
      }
    }),
  );
  return { ok: true, baseDir, entries: sortWorkDirEntries(matched) };
}

const SAFE_WORK_THREAD_ID_RE = /^[A-Za-z0-9._-]+$/;

function validateWorkThreadDirId(channelId: string): string | null {
  const safeId = channelId.trim();
  if (!safeId || safeId.length > 128 || safeId === "." || safeId === ".." || !SAFE_WORK_THREAD_ID_RE.test(safeId)) {
    return null;
  }
  return safeId;
}

function resolveSafeSubdir(rootDir: string, safeId: string): string {
  const root = path.resolve(rootDir);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const dir = path.resolve(root, safeId);
  if (!dir.startsWith(rootPrefix)) throw new Error("Resolved ideas directory escapes root");
  return dir;
}

export function resolveScratchDir(channelId: string, scratchRootDir?: string): string {
  const safeId = validateWorkThreadDirId(channelId);
  if (!safeId) throw new Error("Invalid work thread channelId for ideas directory");
  const dir = resolveSafeSubdir(scratchRootDir ?? path.join(os.homedir(), ".alook", "ideas"), safeId);
  if (scratchRootDir === undefined && !fs.existsSync(dir)) {
    const legacyDir = resolveSafeSubdir(path.join(os.homedir(), ".alook", "scratch"), safeId);
    try {
      if (fs.statSync(legacyDir).isDirectory()) return legacyDir;
    } catch { /* no legacy dir */ }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function removeScratchDir(channelId: string, scratchRootDir?: string): boolean {
  const safeId = validateWorkThreadDirId(channelId);
  if (!safeId) return false;
  const targets = [
    resolveSafeSubdir(scratchRootDir ?? path.join(os.homedir(), ".alook", "ideas"), safeId),
    ...(scratchRootDir === undefined ? [resolveSafeSubdir(path.join(os.homedir(), ".alook", "scratch"), safeId)] : []),
  ];
  let removed = false;
  for (const dir of targets) {
    try {
      if (!fs.existsSync(dir)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    } catch {
      // Fail-soft: deletion cleanup must never throw on missing or locked dirs.
    }
  }
  return removed;
}
