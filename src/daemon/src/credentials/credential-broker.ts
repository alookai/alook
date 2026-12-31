import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ensurePrivateDir } from "../cli/private-json-file.js";
import { sanitizePathSegment } from "../util/security.js";

/** Canonical bot capability names enforced across proxy and local capability routes. */
export type BotCapability = "read" | "send" | "attach" | "server" | "profile" | "friend";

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
  readonly ownerDmChannelId?: string;
  readonly ownerDmRef?: string;
}

export interface VoucherRegistration {
  voucher: string;
  agentId: string;
  launchId: string;
  capabilities: Capability[];
  voucherFile: string;
  clone?: CloneVoucherIdentity;
}

export interface InternalRegistration {
  agentId: string;
  launchId: string;
  capabilities: Set<Capability>;
  voucherFile: string;
  runnerKey: string;
  clone?: CloneVoucherIdentity;
}

export type VoucherCheck =
  | { ok: true; reg: InternalRegistration }
  | { ok: false; status: number; code: string; error: string };

function randomVoucher(prefix: string): string {
  return prefix + crypto.randomBytes(32).toString("base64url");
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

const VOUCHER_DIR_OPTS = { label: "voucher path", rejectWritable: true } as const;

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
    ensurePrivateDir(this.voucherDir, VOUCHER_DIR_OPTS);
    const dir = path.join(this.voucherDir, sanitizePathSegment(agentId, "identifier"));
    ensurePrivateDir(dir, VOUCHER_DIR_OPTS);
    const voucherFile = path.join(
      dir,
      `${sanitizePathSegment(launchId, "identifier")}-${crypto.randomBytes(6).toString("hex")}.token`,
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
    ownerDm?: { channelId?: string; ref?: string },
  ): VoucherRegistration {
    if (!runnerKey) throw new Error("CredentialBroker.mintClone: runnerKey is required");
    const voucher = randomVoucher(this.voucherPrefix);
    const launchId = `clone-${sanitizePathSegment(cloneHandle, "identifier")}-${crypto.randomBytes(4).toString("hex")}`;
    // Keep each clone voucher in its own isolated directory outside `<voucherDir>/<agentId>`
    // so `dirname(ALOOK_PROXY_TOKEN_FILE)` never exposes the main bot's or other bots' vouchers.
    const cloneRootDir = path.join(path.dirname(this.voucherDir), `${path.basename(this.voucherDir)}-clones`);
    ensurePrivateDir(cloneRootDir, VOUCHER_DIR_OPTS);
    const dir = path.join(cloneRootDir, launchId);
    ensurePrivateDir(dir, VOUCHER_DIR_OPTS);
    const voucherFile = path.join(dir, "voucher.token");
    writeVoucherFileStrict(voucherFile, voucher);
    const defaultCloneCaps: BotCapability[] = ["read", "send", "attach", "server"];
    const allowedSet = allowedCapabilities ? new Set(allowedCapabilities) : null;
    const capabilities: Capability[] = allowedSet
      ? defaultCloneCaps.filter((cap) => allowedSet.has(cap))
      : defaultCloneCaps;
    const ownerDmChannelId = ownerDm?.channelId?.trim() || undefined;
    const ownerDmRef = ownerDm?.ref?.trim() || undefined;
    const clone: CloneVoucherIdentity = {
      parentAgentId: agentId,
      cloneHandle,
      ...(ownerDmChannelId && ownerDmRef ? { ownerDmChannelId, ownerDmRef } : {}),
    };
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

  revoke(voucher: string): boolean {
    const reg = this.registrations.get(voucher);
    if (!reg) return false;
    this.registrations.delete(voucher);
    try {
      fs.rmSync(reg.voucherFile, { force: true });
      if (reg.clone) {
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
      if (reg.agentId === agentId && !reg.clone && this.revoke(voucher)) n++;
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

  updateRunnerKey(agentId: string, runnerKey: string): number {
    if (!runnerKey) throw new Error("CredentialBroker.updateRunnerKey: runnerKey is required (per-agent tier-2 credential)");
    let n = 0;
    for (const reg of this.registrations.values()) {
      if (reg.agentId === agentId) {
        reg.runnerKey = runnerKey;
        n++;
      }
    }
    return n;
  }

  updateCloneOwnerDmRef(agentId: string, cloneHandle: string, ownerDmRef: string): void {
    const lower = cloneHandle.toLowerCase();
    for (const reg of this.registrations.values()) {
      if (reg.agentId === agentId && reg.clone?.cloneHandle.toLowerCase() === lower && reg.clone.ownerDmChannelId) {
        reg.clone = { ...reg.clone, ownerDmRef };
      }
    }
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
