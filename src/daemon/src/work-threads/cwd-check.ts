import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WORK_BRANCH_MAX_LENGTH, WORK_CWD_MAX_LENGTH, WORK_ERROR_MAX_LENGTH, truncateUtf8 } from "@alook/shared/community-cli-contract";

export interface WorkCwdCheckResult {
  ok: boolean; exists: boolean; isGitRepo: boolean; resolvedPath: string | null; gitBranch: string | null; error?: string;
}

export function expandHomePath(rawPath: string): string {
  const t = rawPath.trim();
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

export function resolveScratchDir(channelId: string, scratchRootDir?: string): string {
  const safeId = channelId.trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  if (!safeId || safeId === "." || safeId === "..") throw new Error("Invalid work thread channelId for scratch directory");
  const root = path.resolve(scratchRootDir ?? path.join(os.homedir(), ".alook", "scratch"));
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const dir = path.resolve(root, safeId);
  if (dir !== root && !dir.startsWith(rootPrefix)) throw new Error("Resolved scratch directory escapes scratch root");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
