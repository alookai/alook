import * as crypto from "node:crypto";
import * as os from "node:os";
import {
  OWNER_AUTH_RENEW_DOMAIN, OWNER_PAIR_CODE_RE, OWNER_PAIR_SESSION_TTL_MS,
  base64UrlToBytes, buildOwnerSigningInput, createSpake2Submit, verifySpake2ConfirmA,
  type OwnerAuthErrorCode,
  type OwnerBotCertChallengeHostCommand,
  type OwnerBotCertInstallHostCommand,
  type OwnerBotCertMachineFrame,
  type OwnerBotCertRejectHostCommand,
  type OwnerDeviceCert,
} from "@alook/shared/owner-auth";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { OwnerTrustStore } from "./owner-trust-store.js";

const RENEW_INTERVAL_MS = 6 * 3_600_000;
const RENEW_COOLDOWN_MS = 5 * 60_000;
const PAIR_SUBMIT_TIMEOUT_MS = 15_000;

export type BotPairCodeResult =
  | { ok: true; certExpiresAt: number }
  | { ok: false; code: string; error: string; attemptsLeft?: number };

export interface OwnerBotCertControllerOpts {
  store: OwnerTrustStore;
  sendFrame: (frame: OwnerBotCertMachineFrame) => boolean;
  onCertInstalled: () => void;
  isStopping: () => boolean;
  hostname?: string;
  now?: () => number;
  refreshIntervalMs?: number;
  cooldownMs?: number;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  log?: { info: (m: string, f?: Record<string, unknown>) => void; warn: (m: string) => void };
}

export type OwnerBotCertController = ReturnType<typeof createOwnerBotCertController>;

export function verifyBotCertInstallWsCommand(
  store: OwnerTrustStore,
  cert: OwnerDeviceCert,
  nowMs: number,
): { ok: true } | { ok: false; code: OwnerAuthErrorCode; error: string } {
  const st = store.getStatus();
  if ("corrupt" in st) {
    return { ok: false, code: "OWNER_TRUST_CORRUPT", error: "Owner trust store is corrupt." };
  }
  const ma = st.pinned ? st.trust.machineAuth : undefined;
  if (!st.pinned || !ma) {
    return { ok: false, code: "OWNER_TRUST_UNPINNED", error: "Machine bot key unavailable." };
  }
  const v = store.verifyCertAgainstTrust(
    cert,
    st.trust,
    { keyId: ma.keyId, pubKey: ma.pubKey, scope: "bot:message" },
    nowMs,
    { skipSyncStateCheck: true },
  );
  if (!v.ok) return { ok: false, code: v.code, error: v.error };
  const prev = ma.cert;
  if (
    prev && prev.issuerSig !== cert.issuerSig
    && (cert.issuedAt < prev.issuedAt || cert.expiresAt < prev.expiresAt)
  ) {
    return { ok: false, code: "OWNER_CERT_INVALID", error: "Machine bot cert downgrade rejected." };
  }
  return { ok: true };
}

export function createOwnerBotCertController(opts: OwnerBotCertControllerOpts) {
  const nowFn = opts.now ?? Date.now;
  const refreshMs = opts.refreshIntervalMs ?? RENEW_INTERVAL_MS;
  const cooldownMs = opts.cooldownMs ?? RENEW_COOLDOWN_MS;
  const fallbackLabel = `Machine ${(opts.hostname?.trim() || os.hostname()).trim()}`.slice(0, 120);
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastRenewAttemptAt = 0;
  let activeRenewRequestId: string | null = null;
  let pending: {
    requestId: string;
    rootKeyId: string;
    deviceLabel: string;
    pakeA: Uint8Array;
    expiresAt: number;
    pendingKcA?: Uint8Array;
    devicePubKey?: string;
  } | null = null;
  let waiter: {
    requestId: string;
    resolve: (r: BotPairCodeResult) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  const err = (code: string, error: string, attemptsLeft?: number): BotPairCodeResult => ({
    ok: false, code, error, ...(attemptsLeft !== undefined ? { attemptsLeft } : {}),
  });
  const emit = (name: string, outcome: "ok" | "error", errorCode?: string) => {
    try { opts.onOpTelemetry?.({ kind: "operation", name, outcome, ...(errorCode ? { errorCode } : {}) }); } catch {}
  };
  const settle = (r: BotPairCodeResult, requestId?: string) => {
    const w = waiter;
    if (!w || (requestId !== undefined && w.requestId !== requestId)) return;
    waiter = null;
    clearTimeout(w.timer);
    w.resolve(r);
  };
  const failPair = (
    code: string, error: string, telCode?: string, attemptsLeft?: number, requestId?: string,
  ): false => {
    if (telCode) emit("owner_auth.bot_cert_pair", "error", telCode);
    settle(err(code, error, attemptsLeft), requestId);
    return false;
  };
  const stopTimer = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const triggerRenewalIfDue = (): boolean => {
    const nowMs = nowFn();
    if (opts.isStopping() || (lastRenewAttemptAt > 0 && nowMs - lastRenewAttemptAt < cooldownMs)) return false;
    const mat = opts.store.getMachineBotSigner(nowMs, { forRenewal: true });
    if (!mat) return false;
    const requestId = `bren_${crypto.randomBytes(12).toString("hex")}`;
    const nonce = crypto.randomBytes(16).toString("base64url");
    const input = buildOwnerSigningInput(OWNER_AUTH_RENEW_DOMAIN, {
      v: 1, ownerUserId: mat.ownerUserId, deviceKeyId: mat.keyId, iat: nowMs, nonce,
    });
    if (!opts.sendFrame({
      type: "owner:bot_cert_renew", requestId, currentCert: mat.cert, iat: nowMs, nonce,
      renewPopSig: crypto.sign(null, Buffer.from(input, "utf8"), mat.privKey).toString("base64url"),
    })) return false;
    lastRenewAttemptAt = nowMs;
    activeRenewRequestId = requestId;
    return true;
  };
  const handleChallenge = (cmd: OwnerBotCertChallengeHostCommand): boolean => {
    const st = opts.store.getStatus();
    if (!st.pinned || "corrupt" in st) return false;
    if (cmd.ownerRootPubKey !== st.trust.ownerRootPubKey || cmd.rootKeyId !== st.trust.rootKeyId) {
      opts.log?.warn("rejected bot_cert_challenge with mismatched root key");
      emit("owner_auth.bot_cert_pair", "error", "root_mismatch");
      return false;
    }
    const pakeA = base64UrlToBytes(cmd.pakeA);
    if (!pakeA || pakeA.byteLength !== 65) return false;
    settle(err("SUPERSEDED", "Superseded by newer approval challenge."));
    pending = {
      requestId: cmd.requestId, rootKeyId: cmd.rootKeyId,
      deviceLabel: (cmd.deviceLabel?.trim() || fallbackLabel).slice(0, 120),
      pakeA, expiresAt: nowFn() + OWNER_PAIR_SESSION_TTL_MS,
    };
    return true;
  };
  const completePairingWithCode = async (rawCode: string): Promise<BotPairCodeResult> => {
    const code = rawCode.replace(/\D/g, "");
    if (!OWNER_PAIR_CODE_RE.test(code)) return err("INVALID_CODE", "Pairing code must be 6 digits.");
    if (!pending || pending.expiresAt <= nowFn()) {
      pending = null;
      return err("NO_ACTIVE_CHALLENGE", "No active approval challenge on this machine.");
    }
    const st = opts.store.getStatus();
    if (!st.pinned || "corrupt" in st) return err("OWNER_TRUST_UNPINNED", "Owner trust is not pinned.");
    const ma = opts.store.ensureMachineAuthKey();
    if (!ma) return err("MACHINE_KEY_UNAVAILABLE", "Machine bot signing key unavailable.");
    const ch = pending;
    const { pakeB, confirmB, KcA } = await createSpake2Submit({
      code, requestId: ch.requestId, ownerUserId: st.trust.ownerUserId,
      rootKeyId: ch.rootKeyId, pA: ch.pakeA, devicePubKey: ma.pubKey, deviceLabel: ch.deviceLabel,
    });
    if (pending !== ch) return err("SUPERSEDED", "Approval challenge was superseded or cancelled.");
    ch.pendingKcA = KcA;
    ch.devicePubKey = ma.pubKey;
    settle(err("SUPERSEDED", "Superseded by newer code attempt."));
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        if (waiter?.requestId === ch.requestId) settle(err("TIMEOUT", "Main computer timed out."));
      }, PAIR_SUBMIT_TIMEOUT_MS);
      t.unref?.();
      waiter = { requestId: ch.requestId, resolve, timer: t };
      if (!opts.sendFrame({
        type: "owner:bot_cert_submit", requestId: ch.requestId,
        devicePubKey: ma.pubKey, deviceKeyId: ma.keyId, deviceLabel: ch.deviceLabel, pakeB, confirmB,
      })) settle(err("WS_DISCONNECTED", "Machine is disconnected from Alook."));
    });
  };
  const handleInstall = async (cmd: OwnerBotCertInstallHostCommand): Promise<boolean> => {
    const isPair = pending?.requestId === cmd.requestId;
    if (isPair) {
      const ch = pending!;
      if (!ch.pendingKcA || !ch.devicePubKey || !cmd.confirmA) {
        return failPair("CONFIRM_MISSING", "Missing SPAKE2 confirmation tag.", "confirm_missing");
      }
      const ctx = { requestId: cmd.requestId, devicePubKey: ch.devicePubKey, rootKeyId: ch.rootKeyId };
      if (!(await verifySpake2ConfirmA(ch.pendingKcA, ctx, cmd.confirmA))) {
        return failPair(
          "CONFIRM_INVALID", "SPAKE2 confirmation tag mismatch.", "confirm_invalid", undefined, cmd.requestId,
        );
      }
      if (pending === ch) pending = null;
    }
    if (opts.isStopping()) return false;
    const applied = opts.store.installMachineBotCert(cmd.cert, nowFn());
    const op = isPair ? "owner_auth.bot_cert_pair" : "owner_auth.bot_cert_renew";
    if (!applied.ok) {
      emit(op, "error", applied.code);
      if (isPair) settle(err(applied.code, applied.error), cmd.requestId);
      return false;
    }
    if (activeRenewRequestId === cmd.requestId) {
      activeRenewRequestId = null;
      lastRenewAttemptAt = 0;
    }
    emit(op, "ok");
    opts.onCertInstalled();
    if (isPair) settle({ ok: true, certExpiresAt: cmd.cert.expiresAt }, cmd.requestId);
    return true;
  };
  const handleReject = (cmd: OwnerBotCertRejectHostCommand): void => {
    const reason = cmd.reason ?? "denied";
    if (pending?.requestId === cmd.requestId) {
      const retry = reason === "wrong_code" && (cmd.attemptsLeft ?? 0) > 0;
      if (!retry) pending = null;
      const msg = retry ? `Incorrect code (${cmd.attemptsLeft} left).` : `Bot pairing rejected (${reason}).`;
      failPair(reason.toUpperCase(), msg, reason, cmd.attemptsLeft);
    } else if (activeRenewRequestId === cmd.requestId) {
      activeRenewRequestId = null;
      emit("owner_auth.bot_cert_renew", "error", reason);
    }
  };
  return {
    start: () => {
      if (opts.isStopping()) return;
      stopTimer();
      if (refreshMs > 0) {
        timer = setInterval(() => { if (!opts.isStopping()) triggerRenewalIfDue(); }, refreshMs);
        timer.unref?.();
      }
      triggerRenewalIfDue();
    },
    triggerRenewalIfDue, handleChallenge, handleInstall, handleReject, completePairingWithCode,
    clear: () => {
      stopTimer();
      pending = null;
      settle(err("STOPPED", "Daemon is stopping."));
    },
  };
}
