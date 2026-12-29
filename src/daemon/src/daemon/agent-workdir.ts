import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { BOT_INITIAL_MEMORY_MAX_BYTES } from "@alook/shared";
import type { Logger } from "../logger.js";

const SAFE_AGENT_WORKDIR_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function resolveAgentWorkdir(workingDirectoryBase: string, agentId: string): string {
  if (!SAFE_AGENT_WORKDIR_SEGMENT_RE.test(agentId) || /^\.+$/.test(agentId)) {
    throw new Error(`Invalid agentId for working directory: ${JSON.stringify(agentId)}`);
  }
  const base = resolve(workingDirectoryBase);
  const target = resolve(base, agentId);
  const basePrefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (!target.startsWith(basePrefix)) {
    throw new Error(`Resolved agent working directory escapes base: ${JSON.stringify(agentId)}`);
  }
  return join(workingDirectoryBase, agentId);
}

export function ensureAgentWorkdir(workingDirectoryBase: string, agentId: string): string {
  const target = resolveAgentWorkdir(workingDirectoryBase, agentId);
  try {
    if (!lstatSync(workingDirectoryBase).isDirectory()) return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return target;
    mkdirSync(workingDirectoryBase, { recursive: true });
    if (!lstatSync(workingDirectoryBase).isDirectory()) return target;
  }
  try {
    lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        mkdirSync(target);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
      }
    }
  }
  return target;
}

export function seedBotMemoryIfMissing(
  workingDirectory: string,
  seedMemoryMd: string | undefined,
): boolean {
  if (
    !seedMemoryMd ||
    seedMemoryMd.trim().length === 0 ||
    seedMemoryMd.includes("\0") ||
    Buffer.byteLength(seedMemoryMd, "utf8") > BOT_INITIAL_MEMORY_MAX_BYTES
  ) {
    return false;
  }
  let dirStat;
  try {
    dirStat = lstatSync(workingDirectory);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory()) return false;
  const memoryPath = join(workingDirectory, "memory.md");
  try {
    // Reject existing files and dangling symlinks fail-closed (Win32 CREATE_NEW follows dangling symlinks).
    lstatSync(memoryPath);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  try {
    writeFileSync(memoryPath, seedMemoryMd, {
      flag: "wx",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function ensureAgentWorkdirAndSeedMemory(
  workingDirectoryBase: string,
  agentId: string,
  seedMemoryMd?: string,
  log?: Logger,
): string {
  const target = ensureAgentWorkdir(workingDirectoryBase, agentId);
  if (seedMemoryMd === undefined) return target;
  try {
    if (!lstatSync(workingDirectoryBase).isDirectory()) return target;
    seedBotMemoryIfMissing(target, seedMemoryMd);
  } catch (error) {
    log?.warn("failed to seed bot memory.md", {
      agentId,
      err: error instanceof Error ? error.message : String(error),
    });
  }
  return target;
}
