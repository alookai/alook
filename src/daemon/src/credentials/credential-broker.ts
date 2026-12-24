import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ensurePrivateDir } from "../cli/private-json-file.js";
import { sanitizePathSegment } from "../util/security.js";
import {
  MAIN_BOT_POLICY,
  attenuatePolicy,
  authorizeCapability,
  bindOwnerDmScope,
  isBotCapability,
  isDmSidechatRefSyntax,
  isOwnerDmSidechatRef,
  localOnlyClonePolicy,
  normalizeChannelRefOrLower,
  ownerDmClonePolicy,
  policyFromCapabilities,
  singleBoundCloudChannelId,
  type BotCapability,
  type BotPolicy,
} from "./bot-policy.js";

/** A capability token gating which actions a voucher may perform. */
export type Capability = BotCapability;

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

export type CloneOrigin = "bot" | "owner";

export interface CloneVoucherIdentity {
  parentAgentId: string;
  cloneHandle: string;
  ownerDmChannelId?: string;
  ownerDmRef?: string;
  origin?: CloneOrigin;
}

export interface MintCloneOptions {
  parentPolicy?: BotPolicy;
  allowedCapabilities?: readonly string[];
  ownerDmChannelId?: string;
  ownerDmRef?: string;
  origin?: CloneOrigin;
}

export interface VoucherRegistration {
  voucher: string;
  agentId: string;
  launchId: string;
  capabilities: Capability[];
  policy: BotPolicy;
  voucherFile: string;
  clone?: CloneVoucherIdentity;
}

export interface InternalRegistration {
  agentId: string;
  launchId: string;
  policy: BotPolicy;
  parentPolicy?: BotPolicy;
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

function isBotPolicyObject(value: readonly string[] | BotPolicy): value is BotPolicy {
  return !Array.isArray(value) && typeof value === "object" && value !== null && "writeScope" in value;
}

function resolveCapabilitiesToPolicy(input: readonly string[] | BotPolicy): BotPolicy {
  if (isBotPolicyObject(input)) return attenuatePolicy(input, {});
  const valid: BotCapability[] = [];
  for (const cap of input) {
    if (isBotCapability(cap)) valid.push(cap);
  }
  return policyFromCapabilities(valid);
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

  mint(
    agentId: string,
    launchId: string,
    capabilitiesOrPolicy: readonly string[] | BotPolicy,
    runnerKey: string,
  ): VoucherRegistration {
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

    const policy = resolveCapabilitiesToPolicy(capabilitiesOrPolicy);
    const capabilities = [...policy.capabilities];
    this.registrations.set(voucher, {
      agentId,
      launchId,
      policy,
      voucherFile,
      runnerKey,
    });
    return { voucher, agentId, launchId, capabilities, policy, voucherFile };
  }

  mintClone(
    agentId: string,
    cloneHandle: string,
    runnerKey: string,
    optionsOrAllowedCapabilities?: readonly string[] | MintCloneOptions,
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

    const opts: MintCloneOptions = Array.isArray(optionsOrAllowedCapabilities)
      ? { allowedCapabilities: optionsOrAllowedCapabilities }
      : ((optionsOrAllowedCapabilities ?? {}) as MintCloneOptions);
    const parentPolicy = opts.parentPolicy
      ? attenuatePolicy(opts.parentPolicy, {})
      : opts.allowedCapabilities
        ? resolveCapabilitiesToPolicy(opts.allowedCapabilities)
        : MAIN_BOT_POLICY;

    const cleanChannelId = opts.ownerDmChannelId?.trim() || undefined;
    const cleanChannelRef = opts.ownerDmRef?.trim()
      ? normalizeChannelRefOrLower(opts.ownerDmRef)
      : undefined;
    const validChannelBinding = Boolean(cleanChannelId && cleanChannelRef && isDmSidechatRefSyntax(cleanChannelRef));
    const policy = validChannelBinding
      ? ownerDmClonePolicy(parentPolicy, cleanChannelId!, cleanChannelRef!)
      : localOnlyClonePolicy(parentPolicy);
    const boundChannelId = singleBoundCloudChannelId(policy);
    const boundChannelRef =
      boundChannelId && policy.writeScope.kind === "allowlist" && policy.writeScope.cloudChannelRefs.size === 1
        ? [...policy.writeScope.cloudChannelRefs][0]
        : undefined;
    const capabilities = [...policy.capabilities];
    const clone: CloneVoucherIdentity = {
      parentAgentId: agentId,
      cloneHandle,
      ...(boundChannelId && boundChannelRef ? { ownerDmChannelId: boundChannelId, ownerDmRef: boundChannelRef } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
    };
    this.registrations.set(voucher, {
      agentId,
      launchId,
      policy,
      parentPolicy,
      voucherFile,
      runnerKey,
      clone,
    });
    return { voucher, agentId, launchId, capabilities, policy, voucherFile, clone };
  }

  updateCloneOwnerDm(
    agentId: string,
    cloneHandle: string,
    ownerDmChannelId: string,
    ownerDmRef: string,
    ownerHandle?: string,
  ): number {
    const cleanId = ownerDmChannelId.trim();
    const cleanRef = normalizeChannelRefOrLower(ownerDmRef);
    const refValid = ownerHandle !== undefined
      ? isOwnerDmSidechatRef(cleanRef, ownerHandle)
      : isDmSidechatRefSyntax(cleanRef);
    if (!cleanId || !cleanRef || !refValid) return 0;
    const targetLower = cloneHandle.trim().replace(/^@+/, "").toLowerCase();
    let updated = 0;
    for (const reg of this.registrations.values()) {
      if (
        reg.agentId !== agentId
        || !reg.clone
        || reg.clone.cloneHandle.trim().replace(/^@+/, "").toLowerCase() !== targetLower
      ) {
        continue;
      }
      if (reg.clone.ownerDmChannelId && reg.clone.ownerDmChannelId !== cleanId) {
        continue;
      }
      const nextPolicy = bindOwnerDmScope(reg.policy, cleanId, cleanRef, reg.parentPolicy ?? MAIN_BOT_POLICY);
      if (
        singleBoundCloudChannelId(nextPolicy) !== cleanId
        || nextPolicy.writeScope.kind !== "allowlist"
        || !nextPolicy.writeScope.cloudChannelRefs.has(cleanRef)
      ) {
        continue;
      }
      reg.policy = nextPolicy;
      reg.clone = {
        ...reg.clone,
        ownerDmChannelId: cleanId,
        ownerDmRef: cleanRef,
      };
      updated += 1;
    }
    return updated;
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
    if (requiredCapability) {
      const decision = authorizeCapability(reg.policy, requiredCapability);
      if (!decision.allowed) {
        return {
          ok: false,
          status: decision.status,
          code: decision.code,
          error: decision.error,
        };
      }
    }
    return { ok: true, reg };
  }
}
