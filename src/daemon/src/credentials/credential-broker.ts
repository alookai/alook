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

export interface VoucherRegistration {
  voucher: string;
  agentId: string;
  launchId: string;
  capabilities: Capability[];
  voucherFile: string;
}

export interface InternalRegistration {
  agentId: string;
  launchId: string;
  capabilities: Set<Capability>;
  voucherFile: string;
  runnerKey: string;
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

function parseBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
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
    this.upstreamBaseUrl = config.upstreamBaseUrl.replace(/\/+$/, "");
    this.voucherPrefix = config.voucherPrefix ?? "vch_";
    this.clientLabel = config.clientLabel ?? "cli";
    this.headerNames = config.headerNames ?? DEFAULT_HEADER_NAMES;
    this.voucherDir = config.voucherDir ?? path.join(os.tmpdir(), "agent-vouchers");
  }

  mint(agentId: string, launchId: string, capabilities: Capability[], runnerKey: string): VoucherRegistration {
    if (!runnerKey) throw new Error("CredentialBroker.mint: runnerKey is required (per-agent tier-2 credential)");
    const voucher = randomVoucher(this.voucherPrefix);
    const dir = path.join(this.voucherDir, sanitizeIdSegment(agentId));
    fs.mkdirSync(dir, { recursive: true });
    const voucherFile = path.join(dir, `${sanitizeIdSegment(launchId)}.token`);
    fs.writeFileSync(voucherFile, voucher, { mode: 0o600 });

    this.registrations.set(voucher, {
      agentId,
      launchId,
      capabilities: new Set(capabilities),
      voucherFile,
      runnerKey,
    });
    return { voucher, agentId, launchId, capabilities: [...capabilities], voucherFile };
  }

  revoke(voucher: string): boolean {
    const reg = this.registrations.get(voucher);
    if (!reg) return false;
    this.registrations.delete(voucher);
    try {
      fs.rmSync(reg.voucherFile, { force: true });
    } catch {
      // ignore
    }
    return true;
  }

  revokeAgent(agentId: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (reg.agentId === agentId && this.revoke(voucher)) n++;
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
