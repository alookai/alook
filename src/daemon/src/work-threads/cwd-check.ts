import * as fs from "node:fs";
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

function readGitHeadBranch(gitDir: string): string | null {
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (!head) return null;
    if (head.startsWith("ref:")) {
      const ref = head.slice(4).trim();
      const name = ref.startsWith("refs/heads/") ? ref.slice(11) : ref;
      return name ? truncateUtf8(name, WORK_BRANCH_MAX_LENGTH) : null;
    }
    return /^[0-9a-f]{7,64}$/i.test(head) ? head.slice(0, 7) : null;
  } catch { return null; }
}

export function readGitInfo(startDir: string): { isGitRepo: boolean; gitBranch: string | null } {
  for (let cur = startDir, depth = 0; depth < 32; depth += 1) {
    const dotGit = path.join(cur, ".git");
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return { isGitRepo: true, gitBranch: readGitHeadBranch(dotGit) };
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/i.exec(fs.readFileSync(dotGit, "utf8").trim());
        return { isGitRepo: true, gitBranch: m?.[1] ? readGitHeadBranch(path.resolve(cur, m[1].trim())) : null };
      }
    } catch { /* walk up */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { isGitRepo: false, gitBranch: null };
}

export function checkWorkCwd(rawCwd: string): WorkCwdCheckResult {
  const fail = (exists: boolean, error: string): WorkCwdCheckResult =>
    ({ ok: false, exists, isGitRepo: false, resolvedPath: null, gitBranch: null, error: truncateUtf8(error, WORK_ERROR_MAX_LENGTH) });
  const expanded = expandHomePath(rawCwd);
  if (!expanded) return fail(false, "Directory path is empty");
  const abs = path.resolve(expanded);
  try {
    if (!fs.statSync(abs).isDirectory()) return fail(true, "Path exists but is not a directory");
    const resolvedPath = fs.realpathSync(abs);
    if (resolvedPath.length > WORK_CWD_MAX_LENGTH) return fail(true, `Resolved directory path exceeds ${WORK_CWD_MAX_LENGTH} characters`);
    return { ok: true, exists: true, resolvedPath, ...readGitInfo(resolvedPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return fail(code !== "ENOENT" && code !== "ENOTDIR" && code !== "ERR_INVALID_ARG_VALUE", code === "ENOENT" ? `Directory does not exist: ${rawCwd}` : err instanceof Error ? err.message : "Failed to inspect directory");
  }
}

export function listWorkDirs(
  rawPrefix: string,
  deps?: { opendirSync?: typeof fs.opendirSync },
): WorkListDirsResult {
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
  const baseDir = truncateUtf8(formatHomeShorthand(parent), WORK_CWD_MAX_LENGTH);
  const openDir = deps?.opendirSync ?? fs.opendirSync;
  let dirHandle: fs.Dir;
  try {
    dirHandle = openDir(parent);
  } catch {
    return { ok: true, baseDir, entries: [] };
  }
  const showDotfiles = partial.startsWith(".");
  const partialLower = partial.toLowerCase();
  const matched: WorkDirEntry[] = [];
  const MAX_TOTAL_DIRENTS = 2_000;
  let scanned = 0;
  try {
    while (scanned < MAX_TOTAL_DIRENTS && matched.length < WORK_LIST_DIRS_MAX_SCAN) {
      const dirent = dirHandle.readSync();
      if (!dirent) break;
      scanned += 1;
      const name = dirent.name;
      if (!showDotfiles && name.startsWith(".")) continue;
      if (partialLower && !name.toLowerCase().startsWith(partialLower)) continue;
      const fullPath = path.join(parent, name);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try {
          isDir = fs.statSync(fullPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const displayPath = formatHomeShorthand(fullPath);
      if (displayPath.length > WORK_CWD_MAX_LENGTH) continue;
      let isGitRepo = false;
      try {
        isGitRepo = fs.existsSync(path.join(fullPath, ".git"));
      } catch {
        isGitRepo = false;
      }
      matched.push({ name: name.slice(0, 256), path: displayPath, isGitRepo });
    }
  } catch {
    // Return best-effort partial entries collected before read error.
  } finally {
    try {
      dirHandle.closeSync();
    } catch {
      // Ignore close error.
    }
  }
  matched.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return { ok: true, baseDir, entries: matched.slice(0, WORK_LIST_DIRS_MAX_ENTRIES) };
}

function resolveSafeSubdir(rootDir: string, safeId: string): string {
  const root = path.resolve(rootDir);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const dir = path.resolve(root, safeId);
  if (dir !== root && !dir.startsWith(rootPrefix)) throw new Error("Resolved ideas directory escapes root");
  return dir;
}

export function resolveScratchDir(channelId: string, scratchRootDir?: string): string {
  const safeId = channelId.trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  if (!safeId || safeId === "." || safeId === "..") throw new Error("Invalid work thread channelId for ideas directory");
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
