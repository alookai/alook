import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as readline from "node:readline";
import { BUSINESS_SCHEMA_VERSION, type DaemonImTriggerConfig } from "@alook/shared";
import {
  OWNER_PAIR_CODE_RE,
  OWNER_PAIR_SESSION_TTL_MS,
  OwnerDeviceWsFrameSchema,
  base64UrlToBytes,
  createSpake2Submit,
  verifySpake2ConfirmA,
} from "@alook/shared/owner-auth";
import { stripTrailingSlashes } from "../credentials/credential-broker.js";
import { resolveLocalBridgePath, resolveLocalBridgeTokenPath } from "../credentials/local-paths.js";
import { readPrivateRegularFile } from "../cli/private-json-file.js";
import { LOCAL_BRIDGE_EXPECTED_OWNER_HEADER } from "../daemon/local-bridge-server.js";
import {
  DEFAULT_BASE_DIR,
  credentialFilePathByMachineId,
  daemonDirById,
  readCredentialFile,
  savedDaemonMachineIds,
  validateMachineId,
} from "../cli/daemon-state.js";
import {
  OwnerTrustStore,
  stripPrivateMachineAuth,
  toMachineBotWireFields,
  type OwnerMachineAuthPublicInfo,
  type OwnerTrustRecord,
} from "./owner-trust-store.js";

const BOT_WORKDIR_RE = /^bot_[A-Za-z0-9_-]{1,120}$/;

function parseJsonArg(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON for ${label}`);
  }
}

function resolveTrustStore(opts: { id?: string; baseDir?: string }): {
  baseDir: string;
  machineId: string;
  store: OwnerTrustStore;
} {
  const baseDir = opts.baseDir || process.env.ALOOK_DATA_DIR || DEFAULT_BASE_DIR;
  let machineId: string;
  if (opts.id) {
    machineId = validateMachineId(opts.id);
  } else {
    const saved = savedDaemonMachineIds({ baseDir });
    if (saved.length === 0) throw new Error("no saved daemon found; pair this machine first or pass --id <machineId>");
    if (saved.length > 1) throw new Error(`multiple daemons found (${saved.join(", ")}); pass --id <machineId>`);
    machineId = saved[0]!;
  }
  return {
    baseDir,
    machineId,
    store: new OwnerTrustStore({ daemonDir: daemonDirById(baseDir, machineId), machineId }),
  };
}

function discoverLocalBotWorkdirs(baseDir: string): string[] {
  try {
    return fs.readdirSync(baseDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && BOT_WORKDIR_RE.test(e.name))
      .map((e) => e.name).sort().slice(0, 256);
  } catch {
    return [];
  }
}

async function fetchExistingImTriggersForSeed(
  record: ReturnType<typeof readCredentialFile>,
  fetchImpl: typeof fetch,
): Promise<DaemonImTriggerConfig[]> {
  if (!record?.credential || !("serverUrl" in record) || !record.serverUrl) return [];
  try {
    const res = await fetchImpl(`${stripTrailingSlashes(record.serverUrl)}/api/community/daemon/im-triggers`, {
      method: "GET",
      headers: { authorization: `Bearer ${record.credential}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { triggers?: unknown };
    return Array.isArray(data.triggers)
      ? data.triggers.filter((t): t is DaemonImTriggerConfig => Boolean(
          t && typeof t === "object" && !Array.isArray(t)
          && typeof (t as { botId?: unknown }).botId === "string"
          && typeof (t as { triggerId?: unknown }).triggerId === "string"
          && ((t as { provider?: unknown }).provider === "wechat"
            || (t as { provider?: unknown }).provider === "gmail"),
        ))
      : [];
  } catch {
    return [];
  }
}

export function pinOwnerPubKeyOnStart(opts: {
  baseDir: string;
  machineId: string;
  ownerUserId?: string;
  ownerPubKey: string;
  ownerHandle?: string;
}): OwnerTrustRecord {
  const ownerUserId = opts.ownerUserId?.trim();
  if (!ownerUserId) {
    throw new Error("--owner-pubkey requires a resolved ownerUserId from activation or saved credentials");
  }
  const store = new OwnerTrustStore({
    daemonDir: daemonDirById(opts.baseDir, opts.machineId),
    machineId: opts.machineId,
  });
  const res = store.bootstrap({
    ownerUserId,
    ownerRootPubKey: opts.ownerPubKey.trim(),
    ...(opts.ownerHandle?.trim() ? { ownerHandle: opts.ownerHandle.trim() } : {}),
  });
  if (res.ok) return res.trust;
  if (res.code === "OWNER_TRUST_ALREADY_PINNED") {
    const st = store.getStatus();
    if (
      st.pinned && st.trust && st.trust.ownerUserId === ownerUserId
      && st.trust.ownerRootPubKey === opts.ownerPubKey.trim()
    ) {
      return st.trust;
    }
    throw new Error(
      `machine '${opts.machineId}' is already pinned to a different owner key; `
        + `run \`alook daemon trust-owner <pubKey> --id ${opts.machineId}\` to rebind`,
    );
  }
  throw new Error(res.error);
}

export async function daemonTrustOwner(opts: {
  pubKey: string;
  id?: string;
  ownerUserId?: string;
  ownerHandle?: string;
  botCertArg?: string;
  seedBotIds?: readonly string[];
  seedImTriggers?: readonly DaemonImTriggerConfig[];
  fetchImpl?: typeof fetch;
  baseDir?: string;
}): Promise<{
  machineId: string;
  trust: ReturnType<typeof stripPrivateMachineAuth>;
  machineAuth: OwnerMachineAuthPublicInfo | null;
  seededBotIds: string[];
  seededImTriggerCount: number;
}> {
  const { baseDir, machineId, store } = resolveTrustStore(opts);
  const record = readCredentialFile(credentialFilePathByMachineId(baseDir, machineId));
  const ownerUserId = (opts.ownerUserId ?? record?.ownerUserId)?.trim();
  if (!ownerUserId) throw new Error(`ownerUserId is not recorded for '${machineId}'; pass --owner-user-id <userId>`);
  const prev = store.getStatus();
  const prevTrust = prev.pinned && !("corrupt" in prev) ? prev.trust : null;
  const discoveredBots = prevTrust ? Object.keys(prevTrust.authorizedBots) : discoverLocalBotWorkdirs(baseDir);
  const extraBotIds = (opts.seedBotIds ?? []).map((s) => s.trim()).filter(Boolean);
  const mergedBotIds = [...new Set([...discoveredBots, ...extraBotIds])].slice(0, 256);
  const seedImTriggers = prevTrust
    ? undefined
    : (opts.seedImTriggers
      ? [...opts.seedImTriggers]
      : await fetchExistingImTriggersForSeed(record, opts.fetchImpl ?? fetch));
  const res = store.rebind({
    ownerUserId,
    newOwnerRootPubKey: opts.pubKey.trim(),
    ...(opts.ownerHandle?.trim() ? { ownerHandle: opts.ownerHandle.trim() } : {}),
    ...(mergedBotIds.length > 0 ? { seedBotIds: mergedBotIds } : {}),
    ...(seedImTriggers?.length ? { seedImTriggers } : {}),
    nativeConfirmed: true,
  });
  if (!res.ok) throw new Error(res.error);
  store.ensureMachineAuthKey();
  if (opts.botCertArg?.trim()) {
    const rawArg = opts.botCertArg.trim();
    const rawText = rawArg.startsWith("{") ? rawArg : (() => {
      try {
        return fs.readFileSync(rawArg, "utf8");
      } catch {
        throw new Error("invalid JSON for --bot-cert");
      }
    })();
    const certRes = store.installMachineBotCert(parseJsonArg(rawText, "--bot-cert"));
    if (!certRes.ok) throw new Error(certRes.error);
  }
  const st = store.getStatus();
  const finalTrust = st.pinned && !("corrupt" in st) ? st.trust : res.trust;
  return {
    machineId,
    trust: stripPrivateMachineAuth(finalTrust),
    machineAuth: store.getMachineAuthPublicInfo(),
    seededBotIds: mergedBotIds,
    seededImTriggerCount: seedImTriggers?.length ?? Object.keys(finalTrust.authorizedImPolicies).length,
  };
}

export function daemonRevokeOwnerDevice(opts: {
  rawJson?: string;
  filePath?: string;
  id?: string;
  baseDir?: string;
}): { machineId: string; trust: ReturnType<typeof stripPrivateMachineAuth> } {
  const { machineId, store } = resolveTrustStore(opts);
  const text = opts.filePath ? fs.readFileSync(opts.filePath, "utf8") : (opts.rawJson ?? "");
  if (!text.trim()) throw new Error("revocation list JSON is required via --file or --json");
  const res = store.applyRevocationList(parseJsonArg(text, "owner revocation list"));
  if (!res.ok) throw new Error(res.error);
  return { machineId, trust: stripPrivateMachineAuth(res.trust) };
}

export function getDaemonOwnerSecuritySummary(opts: { id?: string; baseDir?: string }): {
  machineId: string;
  pinned: boolean;
  rootKeyId?: string;
  machineBotKeyId?: string;
  machineBotPubKey?: string;
  machineBotCertExpiresAt?: number;
} | null {
  try {
    const { machineId, store } = resolveTrustStore(opts);
    const st = store.getStatus();
    if (!st.pinned || "corrupt" in st) return { machineId, pinned: st.pinned };
    return {
      machineId,
      pinned: true,
      rootKeyId: st.trust.rootKeyId,
      ...toMachineBotWireFields(store.ensureMachineAuthKey()),
    };
  } catch {
    return null;
  }
}

export interface PairBotsWsLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: { data?: unknown }) => void): void;
}

async function readCodeFromStdin(desktopLabel: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return await new Promise<string>((resolve) => {
    rl.question(`Enter the 6-digit code shown on ${desktopLabel}: `, (answer) => {
      rl.close();
      resolve(answer.replace(/\D/g, "").slice(0, 6));
    });
  });
}

/** Pair this machine's `bot:message` Ed25519 key via RFC 9382 SPAKE2-P256 6-digit code flow. */
export async function daemonPairBots(opts: {
  wsUrl: string;
  authToken?: string;
  label?: string;
  id?: string;
  baseDir?: string;
  timeoutMs?: number;
  promptCode?: (desktopLabel: string, attempt: number) => Promise<string>;
  createWebSocket?: (url: string) => PairBotsWsLike;
}): Promise<{ machineId: string; certExpiresAt: number }> {
  const { machineId, store } = resolveTrustStore(opts);
  const st = store.getStatus();
  if (!st.pinned || "corrupt" in st) {
    throw new Error(`machine '${machineId}' is not pinned; run \`alook daemon trust-owner <pubKey>\` first`);
  }
  const { trust } = st;
  const ma = store.ensureMachineAuthKey();
  if (!ma) throw new Error("failed to initialize machine bot signing key");

  const requestedScopes: ["bot:message"] = ["bot:message"];
  const requestId = `req_${crypto.randomBytes(12).toString("hex")}`;
  const deviceLabel = (opts.label?.trim() || `Machine ${os.hostname()}`).slice(0, 120);

  return await new Promise((resolve, reject) => {
    const ws: PairBotsWsLike = opts.createWebSocket ? opts.createWebSocket(opts.wsUrl) : new WebSocket(opts.wsUrl);
    let settled = false;
    let challengePakeA: Uint8Array | null = null;
    let desktopName = "Main computer";
    let pendingKcA: Uint8Array | null = null;
    let attempt = 0;
    const finish = (err: Error | null, res?: { machineId: string; certExpiresAt: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(res!);
    };
    const timer = setTimeout(
      () => finish(new Error("bot pairing timed out waiting for desktop approval")),
      opts.timeoutMs ?? OWNER_PAIR_SESSION_TTL_MS,
    );
    timer.unref?.();
    const sendRequest = () => ws.send(JSON.stringify({
      type: "owner_device:request", requestId, kind: "pair", deviceLabel, requestedScopes,
    }));
    const submitCode = async () => {
      if (!challengePakeA || settled) return;
      attempt += 1;
      const rawCode = opts.promptCode
        ? await opts.promptCode(desktopName, attempt)
        : await readCodeFromStdin(desktopName);
      if (settled) return;
      const code = rawCode.replace(/\D/g, "");
      if (!OWNER_PAIR_CODE_RE.test(code)) {
        return finish(new Error("pairing code must be 6 digits"));
      }
      const { pakeB, confirmB, KcA } = await createSpake2Submit({
        code,
        requestId,
        ownerUserId: trust.ownerUserId,
        rootKeyId: trust.rootKeyId,
        pA: challengePakeA,
        devicePubKey: ma.pubKey,
        deviceLabel,
      });
      pendingKcA = KcA;
      ws.send(JSON.stringify({
        type: "owner_device:submit",
        requestId,
        devicePubKey: ma.pubKey,
        deviceKeyId: ma.keyId,
        deviceLabel,
        pakeB,
        confirmB,
      }));
    };

    ws.addEventListener("open", () => {
      if (opts.authToken) {
        ws.send(JSON.stringify({
          type: "auth", token: opts.authToken, clientKind: "cli", communityContract: BUSINESS_SCHEMA_VERSION,
        }));
      } else sendRequest();
    });
    ws.addEventListener("message", (ev) => {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(String(ev.data ?? "")) as Record<string, unknown>;
      } catch {
        return;
      }
      if (raw.type === "auth.ok") {
        sendRequest();
        return;
      }
      if (raw.type === "auth.error") {
        return finish(new Error(typeof raw.error === "string" ? raw.error : "WS auth failed"));
      }
      const parsed = OwnerDeviceWsFrameSchema.safeParse(raw);
      if (!parsed.success || parsed.data.requestId !== requestId) return;
      const frame = parsed.data;
      if (frame.type === "owner_device:challenge") {
        if (challengePakeA) return;
        if (frame.ownerRootPubKey !== trust.ownerRootPubKey || frame.rootKeyId !== trust.rootKeyId) {
          return finish(new Error("pairing challenge root key mismatch"));
        }
        const rawPakeA = base64UrlToBytes(frame.pakeA);
        if (!rawPakeA || rawPakeA.byteLength !== 65) {
          return finish(new Error("invalid pairing challenge point"));
        }
        challengePakeA = rawPakeA;
        desktopName = frame.desktopLabel ?? "Main computer";
        void submitCode().catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
      } else if (frame.type === "owner_device:approve") {
        if (!pendingKcA || !frame.confirmA) return finish(new Error("unexpected approval before PAKE verification"));
        if (frame.ownerRootPubKey !== trust.ownerRootPubKey) {
          return finish(new Error("approval ownerRootPubKey mismatch"));
        }
        void verifySpake2ConfirmA(
          pendingKcA,
          { requestId, devicePubKey: ma.pubKey, rootKeyId: trust.rootKeyId },
          frame.confirmA,
        ).then((matched) => {
          if (settled) return;
          if (!matched) return finish(new Error("pairing confirmation tag mismatch"));
          const applied = store.installMachineBotCert(frame.cert);
          if (!applied.ok) return finish(new Error(applied.error));
          finish(null, { machineId, certExpiresAt: frame.cert.expiresAt });
        }, (err) => finish(err instanceof Error ? err : new Error(String(err))));
      } else if (frame.type === "owner_device:reject") {
        if (frame.reason === "wrong_code" && (frame.attemptsLeft ?? 0) > 0) {
          void submitCode().catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
          return;
        }
        finish(new Error(`pairing rejected (${frame.reason ?? "denied"})`));
      } else if (frame.type === "owner_device:status" && frame.status !== "pending") {
        finish(new Error(`pairing status: ${frame.status}`));
      }
    });
    ws.addEventListener("error", () => finish(new Error("WebSocket error during bot pairing")));
    ws.addEventListener("close", () => finish(new Error("WebSocket closed before pairing completed")));
  });
}

/** Complete a Main-Computer-initiated bot:message pairing via the running daemon's local bridge. */
export async function daemonPairBotsViaLocalBridge(opts: {
  code: string; id?: string; baseDir?: string; socketPath?: string; authToken?: string; timeoutMs?: number;
}): Promise<{ machineId: string; certExpiresAt: number }> {
  const digits = opts.code.replace(/\D/g, "");
  if (!OWNER_PAIR_CODE_RE.test(digits)) throw new Error("pairing code must be 6 digits");
  const { baseDir, machineId, store } = resolveTrustStore(opts);
  const st = store.getStatus();
  if (!st.pinned || "corrupt" in st) throw new Error(`machine '${machineId}' is not pinned; trust-owner first`);
  const socketPath = resolveLocalBridgePath({ explicitPath: opts.socketPath, daemonDataDir: baseDir });
  if (!socketPath) throw new Error("unable to resolve running daemon local bridge socket path");
  let token = opts.authToken?.trim() ?? "";
  if (!token) {
    const tp = resolveLocalBridgeTokenPath({ socketPath, daemonDataDir: baseDir });
    const read = tp ? readPrivateRegularFile(tp, 4096) : null;
    token = read?.ok ? read.text.trim() : "";
    if (!token) throw new Error(`running daemon bridge not found at ${socketPath}; start the daemon first`);
  }
  const owner = (readCredentialFile(credentialFilePathByMachineId(baseDir, machineId))?.ownerUserId
    ?? st.trust.ownerUserId).trim();
  const payload = Buffer.from(JSON.stringify({ code: digits, machineId }), "utf8");
  const { status, body } = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = http.request({
      socketPath, path: "/v1/owner-trust/complete-bot-pair", method: "POST", timeout: opts.timeoutMs ?? 20_000,
      headers: {
        "content-type": "application/json", "content-length": String(payload.byteLength),
        authorization: `Bearer ${token}`, ...(owner ? { [LOCAL_BRIDGE_EXPECTED_OWNER_HEADER]: owner } : {}),
      },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8").on("data", (c: string) => { raw += c; }).on("end", () => {
        let body: Record<string, unknown> = {};
        try {
          const v: unknown = JSON.parse(raw);
          if (v && typeof v === "object" && !Array.isArray(v)) body = v as Record<string, unknown>;
        } catch {}
        resolve({ status: res.statusCode ?? 500, body });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timed out waiting for daemon bot pairing confirmation")))
      .on("error", (err) => reject(new Error(`failed connecting to running daemon bridge: ${err.message}`)))
      .end(payload);
  });
  if (status === 200 && body.ok === true && typeof body.certExpiresAt === "number") {
    return { machineId, certExpiresAt: body.certExpiresAt };
  }
  throw new Error(typeof body.error === "string" && body.error ? body.error : `bot pairing failed (HTTP ${status})`);
}
