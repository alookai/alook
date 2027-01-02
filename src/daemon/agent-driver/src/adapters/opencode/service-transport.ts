import type { JsonRecord } from "../../internal/acp-lane-base.js";
import type { SpawnedProcessHandle } from "../../internal/adapter.js";
import { scrubDriverErrorMessage } from "../../internal/errors.js";
import {
  delay,
  OpenCodeHttpError,
  OpenCodeIncompatibleError,
  OpenCodePortBindError,
  OpenCodeProtocolError,
  OpenCodeResetRequiredError,
  OpenCodeStoppedError,
  record,
  type ServiceIdentity,
} from "./service-protocol.js";

export interface ServiceTransportConfig {
  readonly fetchFn: typeof fetch;
  readonly password: string;
  readonly requestControllers: Set<AbortController>;
  readonly defaultTimeoutMs: number;
  getBaseUrl(): string;
  isStopping(): boolean;
}

export interface CompatibilityProbeHost {
  readonly startTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly password: string;
  getHealthPath(): string;
  getOpenApiPath(): string;
  getRequiredApiPaths(): readonly string[];
  getProcessStartError(): Error | null;
  getIdentity(): ServiceIdentity | null;
  getStderrBuffer(): string;
  isProcessClosed(proc: SpawnedProcessHandle): boolean;
  acceptsHealth(health: JsonRecord | null): boolean;
  fetchJsonWithTimeout(
    path: string,
    init: RequestInit,
    operation: string,
    timeoutMs?: number,
  ): Promise<{ response: Response; body: unknown }>;
}

export interface SessionOpenHost {
  readonly workingDirectory: string;
  getSelectedModel(): JsonRecord | undefined;
  setSessionId(sessionId: string): void;
  fetchJsonWithTimeout(
    path: string,
    init: RequestInit,
    operation: string,
    timeoutMs?: number,
  ): Promise<{ response: Response; body: unknown }>;
  requestNoContent(
    path: string,
    method: "POST",
    body: JsonRecord | undefined,
    operation: string,
  ): Promise<void>;
}

function buildAuthHeaders(password: string, input?: HeadersInit): Headers {
  const headers = new Headers(input);
  headers.set("authorization", `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`);
  return headers;
}

export async function fetchWithTimeout(
  transport: ServiceTransportConfig,
  path: string,
  init: RequestInit,
  operation: string,
  timeoutMs = transport.defaultTimeoutMs,
): Promise<Response> {
  if (transport.isStopping()) throw new Error("OpenCode service lane is stopping");
  const controller = new AbortController();
  transport.requestControllers.add(controller);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await transport.fetchFn(`${transport.getBaseUrl()}${path}`, {
      ...init,
      headers: buildAuthHeaders(transport.password, init.headers),
      signal: controller.signal,
    });
  } catch (error) {
    throw error instanceof Error ? error : new Error(`OpenCode ${operation} request failed`);
  } finally {
    clearTimeout(timer);
    transport.requestControllers.delete(controller);
  }
}

export async function fetchJsonWithTimeout(
  transport: ServiceTransportConfig,
  path: string,
  init: RequestInit,
  operation: string,
  timeoutMs = transport.defaultTimeoutMs,
): Promise<{ response: Response; body: unknown }> {
  if (transport.isStopping()) throw new OpenCodeStoppedError("OpenCode service lane is stopping");
  const controller = new AbortController();
  transport.requestControllers.add(controller);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await transport.fetchFn(`${transport.getBaseUrl()}${path}`, {
      ...init,
      headers: buildAuthHeaders(transport.password, init.headers),
      signal: controller.signal,
    });
    if (!response.ok) return { response, body: undefined };
    try {
      return { response, body: await response.json() };
    } catch (error) {
      if (timedOut) {
        throw new Error(`OpenCode ${operation} response timed out`);
      }
      if (controller.signal.aborted) throw error;
      throw new OpenCodeProtocolError(`OpenCode ${operation} returned invalid JSON`);
    }
  } catch (error) {
    throw error instanceof Error ? error : new Error(`OpenCode ${operation} request failed`);
  } finally {
    clearTimeout(timer);
    transport.requestControllers.delete(controller);
  }
}

export async function openSseStream(
  transport: ServiceTransportConfig,
  path: string,
  lifecycle: AbortController,
  operation: string,
): Promise<Response> {
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), transport.defaultTimeoutMs);
  timeout.unref?.();
  try {
    const response = await transport.fetchFn(`${transport.getBaseUrl()}${path}`, {
      method: "GET",
      headers: buildAuthHeaders(transport.password, { accept: "text/event-stream" }),
      signal: AbortSignal.any([lifecycle.signal, deadline.signal]),
    });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new OpenCodeHttpError(response.status, operation);
    }
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

export async function consumeSseStream(
  response: Response,
  isStopping: () => boolean,
  consume: (value: unknown) => Promise<void>,
): Promise<void> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!isStopping()) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          throw new OpenCodeProtocolError("OpenCode SSE emitted malformed JSON");
        }
        await consume(parsed);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function verifyOpenApiDocument(host: CompatibilityProbeHost): Promise<void> {
  const { response, body } = await host.fetchJsonWithTimeout(host.getOpenApiPath(), { method: "GET" }, "OpenAPI");
  if (!response.ok) throw new OpenCodeIncompatibleError("Installed OpenCode service does not expose its OpenAPI document");
  const document = record(body);
  const paths = record(document?.paths);
  const required = host.getRequiredApiPaths();
  if (!paths || required.some((path) => !record(paths[path]))) {
    throw new OpenCodeIncompatibleError("Installed OpenCode service is missing required session capabilities");
  }
}

export async function waitForServiceCompatibility(
  host: CompatibilityProbeHost,
  generation: number,
): Promise<void> {
  const deadline = Date.now() + host.startTimeoutMs;
  while (Date.now() < deadline) {
    const startError = host.getProcessStartError();
    if (startError) throw startError;
    const identity = host.getIdentity();
    if (!identity || identity.generation !== generation || host.isProcessClosed(identity.process)) {
      const stderrBuffer = host.getStderrBuffer();
      if (/EADDRINUSE|address already in use/i.test(stderrBuffer)) {
        throw new OpenCodePortBindError("OpenCode service port bind raced");
      }
      const process = identity?.process;
      const detail = scrubDriverErrorMessage(stderrBuffer.replaceAll(host.password, "[redacted]"), "no native stderr");
      throw new Error(`OpenCode service exited before readiness (code=${process?.exitCode ?? "unknown"}, signal=${process?.signalCode ?? "none"}): ${detail}`);
    }
    try {
      const healthTimeoutMs = Math.max(1, Math.min(
        1_000,
        deadline - Date.now(),
        host.requestTimeoutMs,
      ));
      const { response, body } = await host.fetchJsonWithTimeout(
        host.getHealthPath(),
        { method: "GET" },
        "health",
        healthTimeoutMs,
      );
      if (response.ok) {
        const health = record(body);
        if (!host.acceptsHealth(health)) {
          throw new OpenCodeIncompatibleError("Installed OpenCode service did not report healthy status");
        }
        await verifyOpenApiDocument(host);
        return;
      }
      if (response.status === 401) {
        throw new OpenCodeIncompatibleError("OpenCode service rejected session-scoped authentication");
      }
    } catch (error) {
      if (error instanceof OpenCodeIncompatibleError) throw error;
    }
    await delay(25);
  }
  throw new Error("OpenCode service readiness timed out");
}

export async function openServiceSession(
  host: SessionOpenHost,
  resumeId: string | undefined,
): Promise<string> {
  const model = host.getSelectedModel();
  if (resumeId) {
    const { response, body } = await host.fetchJsonWithTimeout(
      `/api/session/${encodeURIComponent(resumeId)}`,
      { method: "GET" },
      "session resume",
    );
    if (response.status === 404) {
      throw new OpenCodeResetRequiredError("OpenCode session cannot be loaded through the v2 service; reset this agent to start a new session");
    }
    if (!response.ok) throw new OpenCodeHttpError(response.status, "session resume");
    const session = record(record(body)?.data);
    if (session?.id !== resumeId) {
      throw new OpenCodeResetRequiredError("OpenCode v2 returned a different resumed session; reset this agent before continuing");
    }
    host.setSessionId(resumeId);
    if (model) {
      await host.requestNoContent(
        `/api/session/${encodeURIComponent(resumeId)}/model`,
        "POST",
        { model },
        "model selection",
      );
    }
    return resumeId;
  }
  const body: JsonRecord = {
    location: { directory: host.workingDirectory },
    ...(model ? { model } : {}),
  };
  const { response, body: responseBody } = await host.fetchJsonWithTimeout("/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, "session create");
  if (!response.ok) throw new OpenCodeHttpError(response.status, "session create");
  const payload = record(responseBody);
  const session = record(payload?.data);
  if (typeof session?.id !== "string" || !/^ses/.test(session.id)) {
    throw new Error("OpenCode v2 did not return a valid session id");
  }
  host.setSessionId(session.id);
  return session.id;
}
