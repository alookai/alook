import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensurePrivateDir, writePrivateTextExclusive } from "./private-json-file.js";

export const SEND_DRAFTS_MAX_FILES = 5;
export const SEND_DRAFTS_MAX_AGE_MS = 60 * 60 * 1000;

export interface SaveStdinDraftOptions {
  env?: NodeJS.ProcessEnv;
  tmpDir?: string;
  nowMs?: number;
  randomHex?: () => string;
}

function isOwnedRealDir(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    return process.platform === "win32" || typeof process.getuid !== "function" || stat.uid === process.getuid();
  } catch {
    return false;
  }
}

function resolveWorkspaceDraftsDir(env: NodeJS.ProcessEnv): string | null {
  const raw = env.ALOOK_WORKSPACE_PATH?.trim();
  if (!raw) return null;
  const workspaceDir = path.resolve(raw);
  if (!isOwnedRealDir(workspaceDir)) return null;
  const dotTmpDir = path.join(workspaceDir, ".tmp");
  const draftsDir = path.join(dotTmpDir, "send-drafts");
  try {
    ensurePrivateDir(dotTmpDir, { label: "workspace temp directory" });
    ensurePrivateDir(draftsDir, { label: "send drafts directory" });
    return draftsDir;
  } catch {
    return null;
  }
}

function defaultSharedTmpDraftsDir(baseTmpDir: string): string {
  const suffix =
    process.platform !== "win32" && typeof process.getuid === "function"
      ? `alook-send-drafts-${process.getuid()}`
      : "alook-send-drafts";
  return path.join(baseTmpDir, suffix);
}

function resolveDraftsDir(env: NodeJS.ProcessEnv, baseTmpDir: string): { dir: string; prune: boolean } | null {
  const workspaceDraftsDir = resolveWorkspaceDraftsDir(env);
  if (workspaceDraftsDir) return { dir: workspaceDraftsDir, prune: true };

  const sharedTmpDir = defaultSharedTmpDraftsDir(baseTmpDir);
  try {
    ensurePrivateDir(sharedTmpDir, { label: "send drafts directory" });
    return { dir: sharedTmpDir, prune: true };
  } catch {
    // Fall back to a fresh mkdtemp dir when the shared tmpdir path fails symlink/owner checks.
  }

  try {
    const fallbackDir = fs.mkdtempSync(path.join(baseTmpDir, "alook-send-draft-"));
    if (process.platform !== "win32") fs.chmodSync(fallbackDir, 0o700);
    return { dir: fallbackDir, prune: false };
  } catch {
    return null;
  }
}

function pruneDraftDir(dir: string, keepPath: string, nowMs: number): void {
  const keepName = path.basename(keepPath);
  const kept: Array<{ fullPath: string; name: string; mtimeMs: number }> = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === keepName || !name.endsWith(".txt")) continue;
    const fullPath = path.join(dir, name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (nowMs - stat.mtimeMs > SEND_DRAFTS_MAX_AGE_MS) {
        fs.unlinkSync(fullPath);
        continue;
      }
      kept.push({ fullPath, name, mtimeMs: stat.mtimeMs });
    } catch {
      // Best-effort cleanup of individual entries.
    }
  }
  kept.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  const maxOthers = Math.max(0, SEND_DRAFTS_MAX_FILES - 1);
  for (const stale of kept.slice(maxOthers)) {
    try {
      fs.unlinkSync(stale.fullPath);
    } catch {
      // Best-effort cleanup.
    }
  }
}

function writeUniqueDraftFile(dir: string, content: string, nextHex: () => string): string {
  for (let attempt = 0; ; attempt += 1) {
    const filePath = path.join(dir, `draft-${nextHex()}.txt`);
    try {
      writePrivateTextExclusive(filePath, content);
      return filePath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 2) continue;
      throw err;
    }
  }
}

export function saveStdinDraft(content: string, options: SaveStdinDraftOptions = {}): string | null {
  try {
    const env = options.env ?? process.env;
    const baseTmpDir = options.tmpDir ?? os.tmpdir();
    const nowMs = options.nowMs ?? Date.now();
    const nextHex = options.randomHex ?? (() => crypto.randomBytes(4).toString("hex"));
    const target = resolveDraftsDir(env, baseTmpDir);
    if (!target) return null;

    const filePath = writeUniqueDraftFile(target.dir, content, nextHex);
    if (target.prune) {
      try {
        pruneDraftDir(target.dir, filePath, nowMs);
      } catch {
        // Best-effort rolling cleanup must never discard a saved draft path.
      }
    }
    return filePath;
  } catch {
    return null;
  }
}

export function formatDraftSavedHint(
  draftPath: string,
  options: { truncatedMaxBytes?: number; alignmentPullCmd?: string; existingHint?: string } = {},
): string {
  const { truncatedMaxBytes, alignmentPullCmd, existingHint } = options;
  if (alignmentPullCmd) {
    if (existingHint) {
      return (
        `${existingHint} Original --stdin text saved to ${draftPath}; `
        + `after reading the new messages, edit if needed and resend with --file "${draftPath}".`
      );
    }
    return (
      `Original --stdin text saved to ${draftPath}. `
      + `Run \`${alignmentPullCmd}\` and read the new messages before resending or editing with --file "${draftPath}".`
    );
  }
  const draftNote = truncatedMaxBytes !== undefined
    ? `Your --stdin input exceeded the ${truncatedMaxBytes}-byte read cap; `
      + `the captured prefix was saved to ${draftPath}. Edit or shorten it and resend with --file "${draftPath}".`
    : `Original --stdin text saved to ${draftPath}. Edit or shorten it and resend with --file "${draftPath}".`;
  return existingHint ? `${existingHint} ${draftNote}` : draftNote;
}
