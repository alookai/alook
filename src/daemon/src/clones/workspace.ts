import * as fs from "node:fs";
import * as path from "node:path";
import type { TurnEndReason } from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import type {
  BuiltinBackendId,
  ProviderQuotaObservation,
  TokenUsageDelta,
  TokenUsageIdentity,
  TokenUsageModelDelta,
} from "@alook/agent-driver";
import type { DaemonBot } from "../daemon/daemon-types.js";
import { ALOOK_RICH_FORMAT_GUIDE_CONTENT, ALOOK_RICH_FORMAT_GUIDE_FILENAME } from "../drivers/workspace-guides.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import { sanitizePathSegment } from "../util/security.js";

export interface CloneActivityChangeEvent {
  agentId: string;
  cloneHandle: string;
  cloneKey: string;
  backendId?: BuiltinBackendId | null;
  model?: string | null;
}

export interface CloneTokenUsageEvent {
  agentId: string;
  cloneHandle: string;
  backendId: BuiltinBackendId;
  usage: TokenUsageDelta;
  model?: string | null;
  byModel?: readonly TokenUsageModelDelta[];
  identity?: TokenUsageIdentity;
}

export interface CloneProviderQuotaEvent {
  agentId: string;
  cloneHandle: string;
  backendId: BuiltinBackendId;
  quota: ProviderQuotaObservation;
  accountId?: string | null;
}

export interface CloneTurnEndedEvent {
  agentId: string;
  cloneHandle: string;
  backendId: BuiltinBackendId | null;
  endReason: TurnEndReason;
  errorCode?: string;
  durationMs: number;
}

const MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN = 256;

export function prefixCloneUsageIdentity(
  cloneHandle: string,
  identity: TokenUsageIdentity,
): TokenUsageIdentity {
  if (typeof identity.source !== "string" || identity.source.trim().length === 0) {
    return identity;
  }
  const prefix = `clone:${cloneHandle}:`;
  const rawSource = identity.source.startsWith(prefix)
    ? identity.source
    : `${prefix}${identity.source}`;
  const suffixLen = MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN - prefix.length;
  const source = rawSource.length <= MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN
    ? rawSource
    : suffixLen > 0
      ? `${prefix}${identity.source.slice(-suffixLen)}`
      : prefix.slice(0, MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN);
  return { ...identity, source };
}

const READONLY_SNAPSHOT_NAMES = new Set(["memory.md", "experiences", ".commits.jsonl"]);
const SYMLINK_REFERENCE_NAMES = new Set([".context_timeline"]);

export function cloneAgentWorkspaceDir(workspaceRootDir: string, agentId: string): string {
  return path.join(workspaceRootDir, sanitizePathSegment(agentId, "clone workspace path"));
}

export function cloneWorkspaceDir(
  workspaceRootDir: string,
  agentId: string,
  cloneHandle: string,
): string {
  return path.join(cloneAgentWorkspaceDir(workspaceRootDir, agentId), sanitizePathSegment(cloneHandle, "clone workspace path"));
}

function listAgentWorkspaceDirNames(workspaceRootDir: string, agentId: string): string[] {
  try {
    return fs.readdirSync(cloneAgentWorkspaceDir(workspaceRootDir, agentId));
  } catch {
    return [];
  }
}

export function pruneOrphanCloneWorkspaces(
  workspaceRootDir: string,
  agentId: string,
  activeCloneHandles: readonly string[],
): void {
  const entries = listAgentWorkspaceDirNames(workspaceRootDir, agentId);
  if (entries.length === 0 && activeCloneHandles.length > 0) return;
  cleanupRemovedCloneWorkspaces(workspaceRootDir, agentId, new Set(entries), activeCloneHandles);
}

function cleanupRemovedCloneWorkspaces(
  workspaceRootDir: string,
  agentId: string,
  candidateNames: ReadonlySet<string>,
  keepCloneHandles: readonly string[],
): void {
  const agentDir = cloneAgentWorkspaceDir(workspaceRootDir, agentId);
  const keepSegments = new Set(keepCloneHandles.map((handle) => sanitizePathSegment(handle, "clone workspace path")));
  for (const name of candidateNames) {
    if (keepSegments.has(name)) continue;
    cleanupCloneWorkspace(path.join(agentDir, name));
  }
  if (keepSegments.size === 0) {
    try { fs.rmdirSync(agentDir); } catch { /* ignore */ }
  }
}

function copyReadOnlyTree(src: string, dest: string): void {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const item of fs.readdirSync(src, { withFileTypes: true })) {
      copyReadOnlyTree(path.join(src, item.name), path.join(dest, item.name));
    }
    fs.chmodSync(dest, 0o555);
    return;
  }
  if (stat.isFile()) {
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o444);
  }
}

function makeWritableRecursive(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try { fs.chmodSync(target, 0o700); } catch { /* ignore */ }
    try {
      for (const name of fs.readdirSync(target)) {
        makeWritableRecursive(path.join(target, name));
      }
    } catch { /* ignore */ }
    return;
  }
  try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
}

export function prepareCloneWorkspace(
  workspaceRootDir: string,
  agentId: string,
  cloneHandle: string,
  mainWorkingDirectory: string,
): string {
  const cloneDir = cloneWorkspaceDir(workspaceRootDir, agentId, cloneHandle);
  fs.mkdirSync(cloneDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(cloneDir, 0o700); } catch { /* ignore */ }

  const hasMainDir = Boolean(mainWorkingDirectory && fs.existsSync(mainWorkingDirectory));
  for (const name of READONLY_SNAPSHOT_NAMES) {
    const dest = path.join(cloneDir, name);
    cleanupCloneWorkspace(dest);
    if (!hasMainDir) continue;
    const src = path.join(mainWorkingDirectory, name);
    if (!fs.existsSync(src)) continue;
    try {
      copyReadOnlyTree(src, dest);
    } catch {
      // Best-effort read-only snapshot.
    }
  }
  for (const name of SYMLINK_REFERENCE_NAMES) {
    const dest = path.join(cloneDir, name);
    cleanupCloneWorkspace(dest);
    if (!hasMainDir) continue;
    const src = path.resolve(mainWorkingDirectory, name);
    if (!fs.existsSync(src)) continue;
    try {
      const stat = fs.statSync(src);
      fs.symlinkSync(src, dest, stat.isDirectory() ? "dir" : "file");
    } catch {
      // Best-effort symlink.
    }
  }
  const guideDest = path.join(cloneDir, ALOOK_RICH_FORMAT_GUIDE_FILENAME);
  cleanupCloneWorkspace(guideDest);
  try {
    fs.writeFileSync(guideDest, ALOOK_RICH_FORMAT_GUIDE_CONTENT, { encoding: "utf8", mode: 0o444 });
    fs.chmodSync(guideDest, 0o444);
  } catch {
    // Best-effort read-only managed guide snapshot.
  }
  return cloneDir;
}

export function cleanupCloneWorkspace(cloneDir: string | null): void {
  if (!cloneDir) return;
  try {
    fs.lstatSync(cloneDir);
  } catch {
    return;
  }
  makeWritableRecursive(cloneDir);
  try {
    fs.rmSync(cloneDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export function buildBotHostConfig(
  botMeta: Omit<DaemonBot, "id"> | undefined,
  overrideHandle?: string,
): HostLaunchContext["config"] {
  return {
    ...(botMeta?.name ? { agentName: botMeta.name } : {}),
    ...(botMeta?.discriminator ? { agentDiscriminator: botMeta.discriminator } : {}),
    ...(overrideHandle
      ? { agentHandle: overrideHandle }
      : botMeta?.name && botMeta?.discriminator
        ? { agentHandle: `@${formatHandle(botMeta.name, botMeta.discriminator)}` }
        : {}),
    ...(botMeta?.description ? { description: botMeta.description } : {}),
    ...(botMeta?.ownerName && botMeta?.ownerDiscriminator
      ? { ownerHandle: `@${formatHandle(botMeta.ownerName, botMeta.ownerDiscriminator)}` }
      : {}),
  };
}
