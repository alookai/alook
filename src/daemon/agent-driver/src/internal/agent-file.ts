/**
 * Agent instruction file — writes system prompt as AGENTS.md + symlinks CLAUDE.md.
 *
 * Claude Code auto-reads CLAUDE.md from cwd, so by writing the system prompt into
 * the workdir as a file (instead of passing it via a CLI flag), the agent picks it
 * up natively. The canonical source is AGENTS.md; CLAUDE.md is a symlink to it.
 * This avoids shell escaping issues with long prompts and lets the agent see its
 * own instructions via the filesystem.
 */
import {
  writeFileSync,
  readFileSync,
  lstatSync,
  symlinkSync,
  unlinkSync,
  existsSync,
  readlinkSync,
  copyFileSync,
} from "fs";
import { join } from "path";
import { createHash } from "crypto";

export const CANONICAL_FILE = "AGENTS.md";
export const SYMLINK_ALIASES = ["CLAUDE.md"];

function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

export function ensureSymlinks(
  workDir: string,
  canonical = CANONICAL_FILE,
  aliases: readonly string[] = SYMLINK_ALIASES,
): void {
  assertInstructionFileName(canonical);
  const canonicalPath = join(workDir, canonical);
  if (!existsSync(canonicalPath)) return;

  for (const alias of aliases) {
    assertInstructionFileName(alias);
    if (alias === canonical) continue;
    const aliasPath = join(workDir, alias);

    try {
      const stat = lstatSync(aliasPath);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(aliasPath);
        if (target === canonical) continue;
        unlinkSync(aliasPath);
      } else {
        const aliasContent = readFileSync(aliasPath, "utf-8");
        const canonicalContent = readFileSync(canonicalPath, "utf-8");
        if (aliasContent === canonicalContent) continue;
        unlinkSync(aliasPath);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }

    try {
      symlinkSync(canonical, aliasPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {

      } else if (code === "EPERM" || code === "EACCES") {
        copyFileSync(canonicalPath, aliasPath);
      } else {
        throw err;
      }
    }
  }
}

function readExistingContent(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw err;
  }
}

function removeUnmanagedAliases(
  workDir: string,
  canonical: string,
  aliases: readonly string[],
  previousCanonical: string | undefined,
  currentCanonical: string,
): void {
  if (canonical !== CANONICAL_FILE) return;
  for (const alias of SYMLINK_ALIASES) {
    if (alias === canonical || aliases.includes(alias)) continue;
    const aliasPath = join(workDir, alias);
    try {
      const stat = lstatSync(aliasPath);
      if (stat.isSymbolicLink()) {
        if (readlinkSync(aliasPath) === canonical) unlinkSync(aliasPath);
      } else if (stat.isFile()) {
        const aliasContent = readFileSync(aliasPath, "utf-8");
        if (
          aliasContent === currentCanonical
          || (previousCanonical !== undefined && aliasContent === previousCanonical)
        ) {
          unlinkSync(aliasPath);
        }
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }
}

export function writeAgentFile(
  workDir: string,
  systemPromptContent: string,
  strategy: { readonly canonical: string; readonly aliases: readonly string[] } = {
    canonical: CANONICAL_FILE,
    aliases: SYMLINK_ALIASES,
  },
): boolean {
  assertInstructionFileName(strategy.canonical);
  const filePath = join(workDir, strategy.canonical);
  const previousCanonical = readExistingContent(filePath);
  const changed = previousCanonical === undefined
    || contentHash(previousCanonical) !== contentHash(systemPromptContent);
  if (changed) {
    writeFileSync(filePath, systemPromptContent, "utf-8");
  }
  ensureSymlinks(workDir, strategy.canonical, strategy.aliases);
  removeUnmanagedAliases(workDir, strategy.canonical, strategy.aliases, previousCanonical, systemPromptContent);
  return changed;
}

function assertInstructionFileName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === "." || name === "..") {
    throw new Error("Instruction file names must be plain workspace basenames");
  }
}
