import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** A capability token gating which actions a voucher may perform. */
export type Capability = string;

/** Header names the proxy stamps onto the upstream request. Host-overridable. */
export interface ProxyHeaderNames {
  agentId: string;
  client: string;
  capabilities: string;
}

const DEFAULT_HEADER_NAMES: ProxyHeaderNames = {
  agentId: "X-Agent-Id",
  client: "X-Client",
  capabilities: "X-Agent-Active-Capabilities",
};

export interface CredentialBrokerConfig {
  upstreamBaseUrl: string;
  clientLabel?: string;
  voucherPrefix?: string;
  headerNames?: ProxyHeaderNames;
  voucherDir?: string;
}

export interface CloneVoucherIdentity {
  parentAgentId: string;
  cloneHandle: string;
}

export interface WorkThreadVoucherIdentity {
  channelId: string;
}

export interface VoucherRegistration {
  voucher: string;
  agentId: string;
  launchId: string;
  capabilities: Capability[];
  voucherFile: string;
  clone?: CloneVoucherIdentity;
  workThread?: WorkThreadVoucherIdentity;
}

export interface InternalRegistration {
  agentId: string;
  launchId: string;
  capabilities: Set<Capability>;
  voucherFile: string;
  runnerKey: string;
  clone?: CloneVoucherIdentity;
  workThread?: WorkThreadVoucherIdentity;
}

export type VoucherCheck =
  | { ok: true; reg: InternalRegistration }
  | { ok: false; status: number; code: string; error: string };

function randomVoucher(prefix: string): string {
  return prefix + crypto.randomBytes(32).toString("base64url");
}

function sanitizeIdSegment(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function parseBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (trimmed.length < 8 || trimmed.slice(0, 6).toLowerCase() !== "bearer") return null;
  if (!/\s/.test(trimmed[6]!)) return null;
  const token = trimmed.slice(6).trim();
  return token.length > 0 && !/[\r\n]/.test(token) ? token : null;
}

function assertPrivateDir(dirPath: string): void {
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`CredentialBroker: refusing non-directory voucher path: ${dirPath}`);
    }
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && existing.uid !== process.getuid()) {
        throw new Error(`CredentialBroker: voucher directory not owned by current user: ${dirPath}`);
      }
      if ((existing.mode & 0o022) !== 0) {
        throw new Error(`CredentialBroker: refusing group/world-writable voucher directory: ${dirPath}`);
      }
      if ((existing.mode & 0o077) !== 0) {
        fs.chmodSync(dirPath, 0o700);
      }
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
  }
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`CredentialBroker: refusing non-directory voucher path: ${dirPath}`);
  }
  if (
    process.platform !== "win32"
    && ((created.mode & 0o077) !== 0
      || (typeof process.getuid === "function" && created.uid !== process.getuid()))
  ) {
    throw new Error(`CredentialBroker: voucher directory failed 0700 ownership check: ${dirPath}`);
  }
}

function writeVoucherFileStrict(voucherFile: string, voucher: string): void {
  fs.writeFileSync(voucherFile, voucher, { mode: 0o600, flag: "wx" });
  if (process.platform !== "win32") {
    fs.chmodSync(voucherFile, 0o600);
  }
}

function removeDirectoryIfReal(dirPath: string): void {
  try {
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore missing or already removed
  }
}

export class CredentialBroker {
  private readonly registrations = new Map<string, InternalRegistration>();
  private readonly voucherPrefix: string;
  private readonly voucherDir: string;
  readonly upstreamBaseUrl: string;
  readonly clientLabel: string;
  readonly headerNames: ProxyHeaderNames;

  constructor(config: CredentialBrokerConfig) {
    if (!config.upstreamBaseUrl) throw new Error("CredentialBroker: upstreamBaseUrl is required");
    this.upstreamBaseUrl = stripTrailingSlashes(config.upstreamBaseUrl);
    this.voucherPrefix = config.voucherPrefix ?? "vch_";
    this.clientLabel = config.clientLabel ?? "cli";
    this.headerNames = config.headerNames ?? DEFAULT_HEADER_NAMES;
    this.voucherDir = config.voucherDir ?? path.join(os.homedir(), ".alook", "vouchers");
  }

  mint(agentId: string, launchId: string, capabilities: Capability[], runnerKey: string): VoucherRegistration {
    if (!runnerKey) throw new Error("CredentialBroker.mint: runnerKey is required (per-agent tier-2 credential)");
    const voucher = randomVoucher(this.voucherPrefix);
    assertPrivateDir(this.voucherDir);
    const dir = path.join(this.voucherDir, sanitizeIdSegment(agentId));
    assertPrivateDir(dir);
    const voucherFile = path.join(
      dir,
      `${sanitizeIdSegment(launchId)}-${crypto.randomBytes(6).toString("hex")}.token`,
    );
    writeVoucherFileStrict(voucherFile, voucher);

    this.registrations.set(voucher, {
      agentId,
      launchId,
      capabilities: new Set(capabilities),
      voucherFile,
      runnerKey,
    });
    return { voucher, agentId, launchId, capabilities: [...capabilities], voucherFile };
  }

  mintClone(
    agentId: string,
    cloneHandle: string,
    runnerKey: string,
    allowedCapabilities?: readonly Capability[],
  ): VoucherRegistration {
    if (!runnerKey) throw new Error("CredentialBroker.mintClone: runnerKey is required");
    const voucher = randomVoucher(this.voucherPrefix);
    const launchId = `clone-${sanitizeIdSegment(cloneHandle)}-${crypto.randomBytes(4).toString("hex")}`;
    // Keep each clone voucher in its own isolated directory outside `<voucherDir>/<agentId>`
    // so `dirname(ALOOK_PROXY_TOKEN_FILE)` never exposes the main bot's or other bots' vouchers.
    const cloneRootDir = path.join(path.dirname(this.voucherDir), `${path.basename(this.voucherDir)}-clones`);
    assertPrivateDir(cloneRootDir);
    const dir = path.join(cloneRootDir, launchId);
    assertPrivateDir(dir);
    const voucherFile = path.join(dir, "voucher.token");
    writeVoucherFileStrict(voucherFile, voucher);
    const defaultCloneCaps: Capability[] = ["read", "attach", "server", "friend", "profile"];
    const allowedSet = allowedCapabilities ? new Set(allowedCapabilities) : null;
    const capabilities: Capability[] = allowedSet
      ? defaultCloneCaps.filter((cap) => allowedSet.has(cap))
      : defaultCloneCaps;
    const clone: CloneVoucherIdentity = { parentAgentId: agentId, cloneHandle };
    this.registrations.set(voucher, {
      agentId,
      launchId,
      capabilities: new Set(capabilities),
      voucherFile,
      runnerKey,
      clone,
    });
    return { voucher, agentId, launchId, capabilities, voucherFile, clone };
  }

  mintWorkThread(channelId: string, machineKey: string): VoucherRegistration {
    if (!machineKey) throw new Error("CredentialBroker.mintWorkThread: machineKey is required");
    const voucher = randomVoucher(this.voucherPrefix);
    const launchId = `work-${sanitizeIdSegment(channelId)}-${crypto.randomBytes(4).toString("hex")}`;
    const rootDir = path.join(path.dirname(this.voucherDir), `${path.basename(this.voucherDir)}-work-threads`);
    assertPrivateDir(rootDir);
    const dir = path.join(rootDir, launchId);
    assertPrivateDir(dir);
    const voucherFile = path.join(dir, "voucher.token");
    writeVoucherFileStrict(voucherFile, voucher);
    const capabilities: Capability[] = ["read", "attach", "send", "server", "friend", "profile"];
    const workThread: WorkThreadVoucherIdentity = { channelId };
    this.registrations.set(voucher, {
      agentId: `work:${channelId}`,
      launchId,
      capabilities: new Set(capabilities),
      voucherFile,
      runnerKey: machineKey,
      workThread,
    });
    return { voucher, agentId: `work:${channelId}`, launchId, capabilities, voucherFile, workThread };
  }

  revoke(voucher: string): boolean {
    const reg = this.registrations.get(voucher);
    if (!reg) return false;
    this.registrations.delete(voucher);
    try {
      fs.rmSync(reg.voucherFile, { force: true });
      if (reg.clone || reg.workThread) {
        removeDirectoryIfReal(path.dirname(reg.voucherFile));
      }
    } catch {
      // ignore
    }
    return true;
  }

  revokeAgent(agentId: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (reg.agentId === agentId && !reg.clone && !reg.workThread && this.revoke(voucher)) n++;
    }
    return n;
  }

  revokeClone(agentId: string, cloneHandle: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (
        reg.agentId === agentId
        && reg.clone?.cloneHandle.toLowerCase() === cloneHandle.toLowerCase()
        && this.revoke(voucher)
      ) {
        n++;
      }
    }
    return n;
  }

  revokeAllClones(agentId: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (reg.agentId === agentId && reg.clone && this.revoke(voucher)) n++;
    }
    return n;
  }

  revokeWorkThread(channelId: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (reg.workThread?.channelId === channelId && this.revoke(voucher)) n++;
    }
    const rootDir = path.join(path.dirname(this.voucherDir), `${path.basename(this.voucherDir)}-work-threads`);
    const prefix = `work-${sanitizeIdSegment(channelId)}-`;
    try {
      for (const entry of fs.readdirSync(rootDir)) {
        if (!entry.startsWith(prefix)) continue;
        if (!/^[0-9a-f]{8}$/.test(entry.slice(prefix.length))) continue;
        removeDirectoryIfReal(path.join(rootDir, entry));
      }
    } catch {
      // ignore missing rootDir
    }
    return n;
  }

  updateRunnerKey(agentId: string, runnerKey: string): number {
    if (!runnerKey) throw new Error("CredentialBroker.updateRunnerKey: runnerKey is required (per-agent tier-2 credential)");
    let n = 0;
    for (const reg of this.registrations.values()) {
      if (reg.agentId === agentId && !reg.workThread) {
        reg.runnerKey = runnerKey;
        n++;
      }
    }
    return n;
  }

  get size(): number {
    return this.registrations.size;
  }

  check(authHeader: string | undefined, requiredCapability?: Capability): VoucherCheck {
    const voucher = parseBearer(authHeader);
    if (!voucher) {
      return { ok: false, status: 401, code: "missing_voucher", error: "missing bearer voucher" };
    }
    const reg = this.registrations.get(voucher);
    if (!reg) {
      return { ok: false, status: 401, code: "invalid_proxy_token", error: "invalid local agent proxy token" };
    }
    if (requiredCapability && !reg.capabilities.has(requiredCapability)) {
      return {
        ok: false,
        status: 403,
        code: "capability_denied",
        error: `capability '${requiredCapability}' not granted to this voucher`,
      };
    }
    return { ok: true, reg };
  }
}
