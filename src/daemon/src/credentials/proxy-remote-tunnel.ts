import { randomUUID } from "node:crypto";
import { E2eeEnvelopeError, openTunnelRes, sealTunnelReq, type MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
} from "../clones/e2ee-trust.js";
import {
  E2EE_PUBKEY_RE,
  REMOTE_REQUEST_ID_RE,
  REMOTE_TUNNEL_TIMEOUT_MS,
  isSamePhysicalHost,
  parseLocalClonesTarget,
  sameHostForbiddenBody,
  type MachineTunnelResFrame,
  type RemoteLocalClonesMainBotIdentity,
} from "../server/contract.js";
import {
  TunnelDurabilityStoreError,
  classifyTunnelFailure,
  type OutboxDeliveryResult,
  type TunnelOutbox,
  type TunnelOutboxEntry,
} from "../clones/tunnel-durability.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { UpstreamFetchInit, UpstreamFetchResponse } from "./proxy-attachment-transport.js";

const DEFAULT_INLINE_RETRY_DELAY_MS = 250;
const QUEUED_HINT =
  "Target machine is currently offline or unreachable; request persisted locally for automatic E2EE delivery on reconnect. Do not resend.";

export interface LocalClonesInnerRequest {
  method: string;
  pathname: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  mainBot?: RemoteLocalClonesMainBotIdentity;
  requestId?: string;
}

export interface RemoteTunnelClient {
  sendTunnelRpc(
    targetMachineId: string,
    reg: InternalRegistration,
    inner: LocalClonesInnerRequest,
  ): Promise<{ status: number; body: unknown }>;
  deliverOutboxRpc(
    entry: TunnelOutboxEntry,
    reg: InternalRegistration,
  ): Promise<OutboxDeliveryResult>;
}

function classifyRpcMutation(inner: LocalClonesInnerRequest): "create" | "queueable" | "readonly" {
  if (inner.method === "POST" && inner.pathname === "/__alook/local/clones") return "create";
  if (
    (inner.method === "POST" && inner.pathname === "/__alook/local/clones/messages")
    || (inner.method === "DELETE" && inner.pathname.startsWith("/__alook/local/clones/"))
    || (inner.method === "POST" && inner.pathname.startsWith("/__alook/local/clones/") && inner.pathname.endsWith("/recover"))
  ) {
    return "queueable";
  }
  return "readonly";
}

function withStableRequestId(inner: LocalClonesInnerRequest): { inner: LocalClonesInnerRequest; requestId: string } {
  const existingBodyNonce =
    typeof inner.body?.nonce === "string" && REMOTE_REQUEST_ID_RE.test(inner.body.nonce)
      ? inner.body.nonce
      : undefined;
  const requestId =
    typeof inner.requestId === "string" && REMOTE_REQUEST_ID_RE.test(inner.requestId)
      ? inner.requestId
      : (existingBodyNonce ?? randomUUID());
  return {
    requestId,
    inner: {
      ...inner,
      requestId,
      body: { ...(inner.body ?? {}), nonce: requestId },
    },
  };
}

interface CachedPeerInfo {
  pubKey: string;
  hostFingerprint?: string;
}

function validateRemoteChannels(
  pathname: string,
  method: string,
  status: number,
  body: unknown,
  remoteMachineId: string,
): boolean {
  if (status < 200 || status >= 300) return true;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  const okChannel = (channel: unknown): boolean => {
    if (typeof channel !== "string") return false;
    const parsed = parseLocalClonesTarget(channel);
    return parsed?.machineId === remoteMachineId && parsed.seq === null;
  };
  if (pathname === "/__alook/local/clones/messages" && method === "GET") {
    return Array.isArray(obj.items)
      && obj.items.every((m) => okChannel((m as { channel?: unknown })?.channel));
  }
  if (pathname === "/__alook/local/clones/messages" && method === "POST") {
    return obj.state !== "sent" || okChannel((obj.message as { channel?: unknown })?.channel);
  }
  if (pathname === "/api/community/users/me/inbox/pull") {
    return (
      Array.isArray(obj.messages)
      && obj.messages.every((m) => okChannel((m as { channel?: unknown })?.channel))
      && (!Array.isArray(obj.ackApplied)
        || obj.ackApplied.every((c) => okChannel((c as { channel?: unknown })?.channel)))
    );
  }
  return true;
}

export function createRemoteTunnelClient(deps: {
  fetchUpstream: (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;
  broker: CredentialBroker;
  selfMachineId?: string;
  selfHostFingerprint?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  tunnelOutbox?: TunnelOutbox;
  resolveMainBot?: (agentId: string) => RemoteLocalClonesMainBotIdentity | undefined;
  timeoutMs?: number;
  inlineRetryDelayMs?: number;
}): RemoteTunnelClient {
  const peerCache = new Map<string, CachedPeerInfo>();
  const peerKeyPinStore = deps.peerKeyPinStore ?? new PeerKeyPinStore();
  const timeoutMs = deps.timeoutMs ?? (REMOTE_TUNNEL_TIMEOUT_MS + 2_000);
  const inlineRetryDelayMs = deps.inlineRetryDelayMs ?? DEFAULT_INLINE_RETRY_DELAY_MS;

  const botHeaders = (reg: InternalRegistration, extra?: Record<string, string>) => ({
    authorization: `Bearer ${reg.runnerKey}`,
    [deps.broker.headerNames.agentId.toLowerCase()]: reg.agentId,
    [deps.broker.headerNames.client.toLowerCase()]: deps.broker.clientLabel,
    [deps.broker.headerNames.capabilities.toLowerCase()]: [...reg.capabilities].join(","),
    ...(extra ?? {}),
  });

  const tunnelErr = (
    status: number,
    code: string,
    error: string,
    hint?: string,
  ): { status: number; body: Record<string, unknown> } => ({
    status,
    body: { error, code, ...(hint ? { hint } : {}) },
  });

  const resolvePeerInfo = async (
    targetMachineId: string,
    reg: InternalRegistration,
  ): Promise<{ ok: true; peer: CachedPeerInfo } | { ok: false; status: number; body: unknown }> => {
    const cacheKey = `${reg.agentId}\0${targetMachineId}`;
    let pinned: string | undefined;
    try {
      pinned = peerKeyPinStore.get(reg.agentId, targetMachineId);
    } catch (err) {
      return {
        ok: false,
        ...(err instanceof E2eeTrustStoreError
          ? tunnelErr(503, err.code, err.message)
          : tunnelErr(503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR)),
      };
    }
    const cached = peerCache.get(cacheKey);
    if (cached) {
      if (!pinned) {
        peerCache.delete(cacheKey);
      } else if (cached.pubKey !== pinned) {
        return { ok: false, ...tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR) };
      } else {
        return { ok: true, peer: cached };
      }
    }
    const r = await deps.fetchUpstream(
      `/api/community/machines/${encodeURIComponent(targetMachineId)}`,
      { method: "GET", headers: botHeaders(reg), signal: AbortSignal.timeout(timeoutMs) },
    );
    const json = (await r.json().catch(() => null)) as {
      e2eePubKey?: unknown;
      hostFingerprint?: unknown;
      error?: string;
      code?: string;
    } | null;
    if (!r.ok) {
      return {
        ok: false,
        status: r.status || 502,
        body: json ?? { error: "failed to resolve target machine", code: "MACHINE_UNAVAILABLE" },
      };
    }
    if (typeof json?.e2eePubKey !== "string" || !E2EE_PUBKEY_RE.test(json.e2eePubKey)) {
      return { ok: false, ...tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR) };
    }
    if (pinned && json.e2eePubKey !== pinned) {
      return { ok: false, ...tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR) };
    }
    return {
      ok: true,
      peer: {
        pubKey: json.e2eePubKey,
        ...(typeof json.hostFingerprint === "string" && json.hostFingerprint
          ? { hostFingerprint: json.hostFingerprint }
          : {}),
      },
    };
  };

  const sendTunnelRpcOnce = async (
    targetMachineId: string,
    reg: InternalRegistration,
    inner: LocalClonesInnerRequest,
  ): Promise<{ status: number; body: unknown; decrypted?: boolean }> => {
    if (!deps.selfMachineId || !deps.e2eeKey) {
      return tunnelErr(503, "clones_unavailable", "remote local clones E2EE unavailable");
    }
    try {
      const resolved = await resolvePeerInfo(targetMachineId, reg);
      if (!resolved.ok) return { status: resolved.status, body: resolved.body };
      if (
        isSamePhysicalHost(
          { hostFingerprint: deps.selfHostFingerprint },
          { hostFingerprint: resolved.peer.hostFingerprint },
        )
      ) {
        return { status: 400, body: sameHostForbiddenBody() };
      }
      const attemptId = randomUUID();
      const aadCtx = {
        src: deps.selfMachineId,
        dst: targetMachineId,
        agentId: reg.agentId,
        requestId: attemptId,
        kind: "rpc" as const,
      };
      const mainBot = inner.mainBot ?? deps.resolveMainBot?.(reg.agentId);
      const payloadToSeal: LocalClonesInnerRequest = mainBot ? { ...inner, mainBot } : inner;
      const { envelope, resKey } = sealTunnelReq(deps.e2eeKey, resolved.peer.pubKey, aadCtx, payloadToSeal);
      const up = await deps.fetchUpstream(
        `/api/community/machines/${encodeURIComponent(targetMachineId)}/local-clones/tunnel`,
        {
          method: "POST",
          headers: botHeaders(reg, { "content-type": "application/json" }),
          body: JSON.stringify({ requestId: attemptId, envelope }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      const wire = (await up.json().catch(() => null)) as Partial<MachineTunnelResFrame> | null;
      if (!wire || typeof wire !== "object") {
        return tunnelErr(502, "invalid_upstream_response", "remote tunnel returned non-JSON response");
      }
      if (up.status === 426 && wire.code === E2EE_UPGRADE_REQUIRED_CODE) {
        return tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR);
      }
      if (up.status === 409 && wire.code === "E2EE_KEY_MISMATCH") {
        return tunnelErr(409, "E2EE_KEY_MISMATCH", E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
      }
      if (up.status === 403 && wire.code === E2EE_KEY_PIN_MISMATCH_CODE) {
        return tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
      }
      if (up.status !== 200 || !wire.envelope) {
        return tunnelErr(
          up.status || 502,
          wire.code ?? "rpc_failed",
          wire.error ?? "remote tunnel failed",
          typeof wire.hint === "string" && wire.hint ? wire.hint : undefined,
        );
      }
      let decrypted: { status: number; body: unknown };
      try {
        decrypted = openTunnelRes<{ status: number; body: unknown }>(resKey, aadCtx, wire.envelope);
      } catch (err) {
        if (err instanceof E2eeEnvelopeError && err.code === E2EE_UPGRADE_REQUIRED_CODE) {
          return tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR);
        }
        if (err instanceof E2eeEnvelopeError && err.code === "E2EE_STALE_ENVELOPE") {
          return tunnelErr(409, "E2EE_STALE_ENVELOPE", err.message);
        }
        throw err;
      }
      if (!validateRemoteChannels(inner.pathname, inner.method, decrypted.status, decrypted.body, targetMachineId)) {
        return tunnelErr(502, "invalid_upstream_response", "remote machine returned invalid channel payload");
      }
      peerKeyPinStore.pin(reg.agentId, targetMachineId, resolved.peer.pubKey);
      peerCache.set(`${reg.agentId}\0${targetMachineId}`, resolved.peer);
      return { status: decrypted.status, body: decrypted.body, decrypted: true };
    } catch (err) {
      if (err instanceof E2eeTrustStoreError) return tunnelErr(503, err.code, err.message);
      const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      return tunnelErr(
        timeout ? 504 : 502,
        timeout ? "RPC_TIMEOUT" : "rpc_failed",
        timeout
          ? "remote tunnel timed out"
          : err instanceof Error
            ? err.message
            : "remote tunnel failed",
      );
    }
  };

  const errorCodeOf = (body: unknown): string | undefined =>
    body && typeof body === "object" && !Array.isArray(body) && typeof (body as { code?: unknown }).code === "string"
      ? (body as { code: string }).code
      : undefined;

  const errorMsgOf = (body: unknown): string | undefined =>
    body && typeof body === "object" && !Array.isArray(body) && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : undefined;

  return {
    async sendTunnelRpc(targetMachineId, reg, inner) {
      const kind = classifyRpcMutation(inner);
      const prepared = kind === "readonly" ? { inner, requestId: undefined } : withStableRequestId(inner);
      let res = await sendTunnelRpcOnce(targetMachineId, reg, prepared.inner);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (res.decrypted && res.status >= 200 && res.status < 300) {
          return { status: res.status, body: res.body };
        }
        const code = errorCodeOf(res.body);
        const cls = classifyTunnelFailure(res.status, code);
        if (!cls.retryable || kind === "readonly") {
          if (cls.purgeAgent) deps.tunnelOutbox?.purgeAgent(reg.agentId);
          if (cls.purgeTarget) {
            peerCache.delete(`${reg.agentId}\0${targetMachineId}`);
            deps.tunnelOutbox?.purgeTarget(targetMachineId);
          }
          return { status: res.status, body: res.body };
        }
        if (attempt === 1 || code === "MACHINE_OFFLINE") break;
        if (inlineRetryDelayMs > 0) await new Promise((r) => setTimeout(r, inlineRetryDelayMs));
        res = await sendTunnelRpcOnce(targetMachineId, reg, prepared.inner);
      }
      if (kind !== "queueable" || !deps.tunnelOutbox || !prepared.requestId) {
        return { status: res.status, body: res.body };
      }
      const persistable = deps.resolveMainBot
        ? (({ mainBot: _omitMainBot, ...rest }) => rest)(prepared.inner)
        : prepared.inner;
      try {
        deps.tunnelOutbox.enqueue({
          requestId: prepared.requestId,
          kind: "rpc",
          agentId: reg.agentId,
          targetMachineId,
          payload: persistable as unknown as Record<string, unknown>,
        });
      } catch (err) {
        if (err instanceof TunnelDurabilityStoreError) return tunnelErr(503, err.code, err.message);
        throw err;
      }
      const channel = typeof prepared.inner.body?.channel === "string" ? prepared.inner.body.channel : undefined;
      return {
        status: 202,
        body: {
          state: "queued",
          queued: true,
          requestId: prepared.requestId,
          targetMachineId,
          ...(channel ? { channel } : {}),
          hint: QUEUED_HINT,
        },
      };
    },
    async deliverOutboxRpc(entry, reg) {
      const inner = entry.payload as unknown as LocalClonesInnerRequest;
      const mainBot = deps.resolveMainBot?.(reg.agentId) ?? inner.mainBot;
      const res = await sendTunnelRpcOnce(entry.targetMachineId, reg, {
        ...inner,
        requestId: entry.requestId,
        ...(mainBot ? { mainBot } : {}),
      });
      if (res.decrypted && res.status >= 200 && res.status < 300) {
        return { outcome: "delivered" };
      }
      const code = errorCodeOf(res.body);
      const error = errorMsgOf(res.body);
      const cls = classifyTunnelFailure(res.status, code);
      if (cls.retryable) {
        return { outcome: "retryable", status: res.status, code, error };
      }
      if (cls.purgeTarget) peerCache.delete(`${entry.agentId}\0${entry.targetMachineId}`);
      return {
        outcome: "terminal",
        status: res.status,
        code,
        error,
        ...(cls.purgeAgent ? { purgeAgent: true } : {}),
        ...(cls.purgeTarget ? { purgeTarget: true } : {}),
      };
    },
  };
}
