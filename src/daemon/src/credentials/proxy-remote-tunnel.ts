import { randomUUID } from "node:crypto";
import { openTunnelRes, sealTunnelReq, type MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_PUBKEY_RE,
  REMOTE_TUNNEL_TIMEOUT_MS,
  isSamePhysicalHost,
  parseLocalClonesTarget,
  sameHostForbiddenBody,
  type MachineTunnelResFrame,
} from "../server/contract.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { UpstreamFetchInit, UpstreamFetchResponse } from "./proxy-attachment-transport.js";

export interface LocalClonesInnerRequest {
  method: string;
  pathname: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface RemoteTunnelClient {
  sendTunnelRpc(
    targetMachineId: string,
    reg: InternalRegistration,
    inner: LocalClonesInnerRequest,
  ): Promise<{ status: number; body: unknown }>;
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
  timeoutMs?: number;
}): RemoteTunnelClient {
  const peerCache = new Map<string, CachedPeerInfo>();
  const timeoutMs = deps.timeoutMs ?? (REMOTE_TUNNEL_TIMEOUT_MS + 2_000);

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
    const cached = peerCache.get(targetMachineId);
    if (cached) return { ok: true, peer: cached };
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
      return {
        ok: false,
        ...tunnelErr(409, "UPGRADE_REQUIRED", "target machine daemon requires upgrade for E2EE remote clones"),
      };
    }
    const peer: CachedPeerInfo = {
      pubKey: json.e2eePubKey,
      ...(typeof json.hostFingerprint === "string" && json.hostFingerprint
        ? { hostFingerprint: json.hostFingerprint }
        : {}),
    };
    peerCache.set(targetMachineId, peer);
    return { ok: true, peer };
  };

  return {
    async sendTunnelRpc(targetMachineId, reg, inner) {
      if (!deps.selfMachineId || !deps.e2eeKey) {
        return tunnelErr(503, "clones_unavailable", "remote local clones E2EE unavailable");
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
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
          const requestId = randomUUID();
          const aadCtx = {
            src: deps.selfMachineId,
            dst: targetMachineId,
            agentId: reg.agentId,
            requestId,
            kind: "rpc" as const,
          };
          const { envelope, resKey } = sealTunnelReq(deps.e2eeKey, resolved.peer.pubKey, aadCtx, inner);
          const up = await deps.fetchUpstream(
            `/api/community/machines/${encodeURIComponent(targetMachineId)}/local-clones/tunnel`,
            {
              method: "POST",
              headers: botHeaders(reg, { "content-type": "application/json" }),
              body: JSON.stringify({ requestId, envelope }),
              signal: AbortSignal.timeout(timeoutMs),
            },
          );
          const wire = (await up.json().catch(() => null)) as Partial<MachineTunnelResFrame> | null;
          if (!wire || typeof wire !== "object") {
            return tunnelErr(502, "invalid_upstream_response", "remote tunnel returned non-JSON response");
          }
          if (up.status === 409 && wire.code === "E2EE_KEY_MISMATCH" && attempt === 0) {
            peerCache.delete(targetMachineId);
            continue;
          }
          if (up.status !== 200 || !wire.envelope) {
            return tunnelErr(
              up.status || 502,
              wire.code ?? "rpc_failed",
              wire.error ?? "remote tunnel failed",
              typeof wire.hint === "string" && wire.hint ? wire.hint : undefined,
            );
          }
          const decrypted = openTunnelRes<{ status: number; body: unknown }>(resKey, aadCtx, wire.envelope);
          if (!validateRemoteChannels(inner.pathname, inner.method, decrypted.status, decrypted.body, targetMachineId)) {
            return tunnelErr(502, "invalid_upstream_response", "remote machine returned invalid channel payload");
          }
          return { status: decrypted.status, body: decrypted.body };
        } catch (err) {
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
      }
      return tunnelErr(409, "E2EE_KEY_MISMATCH", "E2EE key mismatch");
    },
  };
}
