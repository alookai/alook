import {
  CommunityMachineAutoPairExchangeRequestSchema,
  CommunityMachineAutoPairExchangeResponseSchema,
} from "@alook/shared";
import type { RuntimeInfo } from "../discovery.js";
import { ALOOK_TOKEN_REDACTION_RE } from "../util/security.js";
import { validateMachineId } from "./daemon-state.js";

export const MAX_CREDENTIAL_STDIN_BYTES = 16 * 1024;
const AUTO_PAIR_EXCHANGE_TIMEOUT_MS = 30_000;

export type StdinCredentialPayload =
  | {
      type: "machine-key";
      machineKey: string;
    }
  | {
      type: "auto-pair-bootstrap";
      machineId: string;
      bootstrapToken: string;
      deviceFingerprint: string;
      serverUrl?: string;
      wsUrl?: string;
    };

function scrubSecretText(value: string): string {
  return value.replace(ALOOK_TOKEN_REDACTION_RE, "[redacted-token]");
}

function readOptionalUrlString(record: Record<string, unknown>, key: "serverUrl" | "wsUrl"): string | undefined {
  const raw = record[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error(`stdin credential payload field '${key}' must be a string`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseStdinCredentialPayload(raw: string): StdinCredentialPayload {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("empty credential payload on stdin");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("invalid JSON credential payload on stdin");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("credential payload on stdin must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.type === "machine-key") {
    const machineKey = typeof record.machineKey === "string" ? record.machineKey.trim() : "";
    if (!machineKey.startsWith("cmk_") && !machineKey.startsWith("cmt_")) {
      throw new Error("stdin machine-key payload must provide a valid cmk_ or cmt_ key");
    }
    return { type: "machine-key", machineKey };
  }
  if (record.type === "auto-pair-bootstrap") {
    const machineIdRaw = typeof record.machineId === "string" ? record.machineId.trim() : "";
    if (!machineIdRaw) {
      throw new Error("stdin auto-pair-bootstrap payload requires machineId");
    }
    const machineId = validateMachineId(machineIdRaw);
    const bootstrapToken = typeof record.bootstrapToken === "string" ? record.bootstrapToken.trim() : "";
    if (!bootstrapToken.startsWith("cmbp_")) {
      throw new Error("stdin auto-pair-bootstrap payload requires a cmbp_ bootstrapToken");
    }
    const deviceFingerprint = typeof record.deviceFingerprint === "string" ? record.deviceFingerprint.trim() : "";
    if (!deviceFingerprint) {
      throw new Error("stdin auto-pair-bootstrap payload requires deviceFingerprint");
    }
    const serverUrl = readOptionalUrlString(record, "serverUrl");
    const wsUrl = readOptionalUrlString(record, "wsUrl");
    return {
      type: "auto-pair-bootstrap",
      machineId,
      bootstrapToken,
      deviceFingerprint,
      ...(serverUrl ? { serverUrl } : {}),
      ...(wsUrl ? { wsUrl } : {}),
    };
  }
  throw new Error("unsupported stdin credential payload type");
}

export async function readCredentialFromStdin(
  input: NodeJS.ReadableStream = process.stdin,
  maxBytes: number = MAX_CREDENTIAL_STDIN_BYTES,
): Promise<StdinCredentialPayload> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of input) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error(`stdin credential payload exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return parseStdinCredentialPayload(Buffer.concat(chunks).toString("utf8"));
}

export interface AutoPairBootstrapExchangeParams {
  serverUrl: string;
  machineId: string;
  bootstrapToken: string;
  deviceFingerprint: string;
  hostname: string;
  platform: string;
  arch: string;
  osRelease: string;
  daemonVersion: string;
  runtimeReport?: RuntimeInfo[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface AutoPairBootstrapExchangeResult {
  machineId: string;
  ownerUserId: string;
  credential: string;
}

export async function exchangeAutoPairBootstrap(
  params: AutoPairBootstrapExchangeParams,
): Promise<AutoPairBootstrapExchangeResult> {
  const expectedMachineId = validateMachineId(params.machineId);
  const requestBody = CommunityMachineAutoPairExchangeRequestSchema.parse({
    machineId: expectedMachineId,
    bootstrapToken: params.bootstrapToken,
    deviceFingerprint: params.deviceFingerprint,
    hostname: params.hostname,
    platform: params.platform,
    arch: params.arch,
    osRelease: params.osRelease,
    daemonVersion: params.daemonVersion,
    ...(params.runtimeReport ? { runtimeReport: params.runtimeReport } : {}),
  });

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, params.timeoutMs ?? AUTO_PAIR_EXCHANGE_TIMEOUT_MS);
  timeout.unref?.();

  const fetchImpl = params.fetchImpl ?? fetch;
  let response: Response;
  let json: unknown;
  try {
    response = await fetchImpl(`${params.serverUrl.replace(/\/+$/, "")}/api/community/machines/auto-pair/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    json = await response.json().catch(() => null);
  } catch (error) {
    throw new Error(
      timedOut
        ? "auto-pair bootstrap exchange timed out"
        : `auto-pair bootstrap exchange failed: ${scrubSecretText(error instanceof Error ? error.message : String(error))}`,
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    const serverMessage = json && typeof json === "object" && typeof (json as { error?: unknown }).error === "string"
      ? scrubSecretText((json as { error: string }).error)
      : `auto-pair bootstrap exchange failed (${response.status})`;
    throw new Error(serverMessage);
  }

  const parsed = CommunityMachineAutoPairExchangeResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error("auto-pair bootstrap exchange returned an invalid response");
  }
  const returnedMachineId = validateMachineId(parsed.data.machineId);
  if (returnedMachineId !== expectedMachineId) {
    throw new Error("auto-pair bootstrap exchange returned a mismatched machineId");
  }
  if (!parsed.data.credential.startsWith("cmk_")) {
    throw new Error("auto-pair bootstrap exchange returned an invalid credential");
  }
  return {
    machineId: returnedMachineId,
    ownerUserId: parsed.data.ownerUserId,
    credential: parsed.data.credential,
  };
}
