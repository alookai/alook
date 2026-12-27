import type { EventEmitter } from "node:events";
import { messageModelObservation } from "../../internal/model-observation.js";
import type { AdapterEvent } from "../../internal/adapter.js";
import { contextUsageTelemetry, SettledUsageProjector } from "../../internal/token-usage.js";
import {
  codeFromError,
  HISTORY_PAGE_LIMIT,
  messageFromError,
  OpenCodeHttpError,
  OpenCodeProtocolError,
  record,
  type ActiveRoot,
} from "./service-protocol.js";

export interface DurableEventState {
  readonly durableSeqById: Map<string, number>;
  readonly durableIdBySeq: Map<number, string>;
  readonly toolNames: Map<string, string>;
  readonly usageProjector: SettledUsageProjector;
}

export function createDurableEventState(): DurableEventState {
  return {
    durableSeqById: new Map<string, number>(),
    durableIdBySeq: new Map<number, string>(),
    toolNames: new Map<string, string>(),
    usageProjector: new SettledUsageProjector(),
  };
}

export interface DurableEventHost {
  readonly events: EventEmitter;
  readonly durableState: DurableEventState;
  getSessionId(): string | null;
  isStopping(): boolean;
  getLastDurableSeq(): number;
  setLastDurableSeq(seq: number): void;
  getActiveRoot(): ActiveRoot | null;
  fetchJsonWithTimeout(
    path: string,
    init: RequestInit,
    operation: string,
  ): Promise<{ response: Response; body: unknown }>;
  handleDurableEvent(value: unknown, project: boolean): Promise<number>;
  scheduleEvaluation(): void;
}

export async function fetchHistoryPages(
  host: DurableEventHost,
  project: boolean,
): Promise<void> {
  if (!host.getSessionId() || host.isStopping()) return;
  let hasMore = true;
  let historyCursor = host.getLastDurableSeq();
  while (hasMore && !host.isStopping()) {
    const sessionId = host.getSessionId();
    if (!sessionId) return;
    const { response, body: responseBody } = await host.fetchJsonWithTimeout(
      `/api/session/${encodeURIComponent(sessionId)}/history?after=${historyCursor}&limit=${HISTORY_PAGE_LIMIT}`,
      { method: "GET" },
      "session history",
    );
    if (!response.ok) throw new OpenCodeHttpError(response.status, "session history");
    const body = record(responseBody);
    if (!Array.isArray(body?.data) || typeof body.hasMore !== "boolean") {
      throw new OpenCodeProtocolError("OpenCode session history returned an invalid page");
    }
    const before = historyCursor;
    for (const event of body.data) {
      historyCursor = Math.max(historyCursor, await host.handleDurableEvent(event, project));
    }
    hasMore = body.hasMore;
    if (hasMore && historyCursor === before) {
      throw new OpenCodeProtocolError("OpenCode session history cursor did not advance");
    }
  }
}

export async function processDurableEvent(
  host: DurableEventHost,
  value: unknown,
  project: boolean,
): Promise<number> {
  const state = host.durableState;
  const event = record(value);
  const durable = record(event?.durable);
  const data = record(event?.data);
  const backendSessionId = host.getSessionId();
  if (
    !event
    || !backendSessionId
    || typeof event.id !== "string"
    || typeof event.type !== "string"
    || !durable
    || durable.aggregateID !== backendSessionId
    || !Number.isInteger(durable.seq)
    || Number(durable.seq) < 0
    || data?.sessionID !== backendSessionId
  ) {
    throw new OpenCodeProtocolError("OpenCode session stream emitted an invalid durable event");
  }
  const seq = Number(durable.seq);
  const priorSeq = state.durableSeqById.get(event.id);
  if (priorSeq !== undefined) {
    if (priorSeq !== seq) {
      throw new OpenCodeProtocolError("OpenCode replayed a durable event id at a different sequence");
    }
    return seq;
  }
  const priorId = state.durableIdBySeq.get(seq);
  if (priorId !== undefined) {
    throw new OpenCodeProtocolError("OpenCode emitted different durable event ids at the same sequence");
  }
  if (seq < host.getLastDurableSeq()) {
    throw new OpenCodeProtocolError("OpenCode emitted an unseen durable event below the replay cursor");
  }
  state.durableSeqById.set(event.id, seq);
  state.durableIdBySeq.set(seq, event.id);
  const root = host.getActiveRoot();
  host.setLastDurableSeq(Math.max(host.getLastDurableSeq(), seq));
  if (event.type === "session.next.prompt.admitted") {
    const messageId = data.messageID;
    if (root && typeof messageId === "string") {
      root.durableAdmissions.set(messageId, seq);
      const expected = root.frontier.get(messageId);
      if (expected !== undefined) {
        if (expected !== seq) {
          throw new OpenCodeProtocolError("OpenCode durable prompt admission sequence did not match its receipt");
        }
        root.observedAdmissions.add(messageId);
      }
    }
  }
  if (!project || !root || seq <= root.baselineSeq) {
    host.scheduleEvaluation();
    return seq;
  }
  switch (event.type) {
    case "session.next.step.started": {
      const model = messageModelObservation(data);
      if (model) {
        host.events.emit("runtime_event", { ...model, observation: { ...model.observation, source: "session" } });
      }
      host.events.emit("runtime_event", {
        kind: "internal_progress",
        source: "opencode.service",
        itemType: "step_started",
      } satisfies AdapterEvent);
      break;
    }
    case "session.next.text.ended":
      if (typeof data.text === "string" && data.text.length > 0) {
        host.events.emit("runtime_event", { kind: "assistant_message_completed", text: data.text } satisfies AdapterEvent);
      }
      break;
    case "session.next.reasoning.ended":
      if (typeof data.text === "string" && data.text.length > 0) {
        host.events.emit("runtime_event", { kind: "assistant_reasoning_completed", text: data.text } satisfies AdapterEvent);
      }
      break;
    case "session.next.tool.called":
      if (typeof data.callID === "string") {
        const name = typeof data.tool === "string" ? data.tool : "OpenCode tool";
        state.toolNames.set(data.callID, name);
        host.events.emit("runtime_event", { kind: "tool_call", callId: data.callID, name, input: data.input } satisfies AdapterEvent);
      }
      break;
    case "session.next.tool.success":
    case "session.next.tool.failed":
      if (typeof data.callID === "string") {
        const name = state.toolNames.get(data.callID) ?? "OpenCode tool";
        state.toolNames.delete(data.callID);
        host.events.emit("runtime_event", {
          kind: "tool_output",
          callId: data.callID,
          name,
          outcome: event.type === "session.next.tool.failed" ? "failed" : "success",
          output: data.output,
        } satisfies AdapterEvent);
      }
      break;
    case "session.next.compaction.started":
      host.events.emit("runtime_event", { kind: "compaction_started" } satisfies AdapterEvent);
      break;
    case "session.next.compaction.ended":
      host.events.emit("runtime_event", { kind: "compaction_finished" } satisfies AdapterEvent);
      break;
    case "session.next.step.ended": {
      if (typeof data.finish !== "string") {
        throw new OpenCodeProtocolError("OpenCode step outcome omitted its finish reason");
      }
      if (data.finish !== "tool-calls") {
        const successful = data.finish === "stop" || data.finish === "length" || data.finish === "content-filter";
        root.outcomes.push({
          seq,
          ok: successful,
          ...(!successful ? {
            code: "opencode.unsupported_finish",
            message: "OpenCode reported an unsupported final step outcome",
          } : {}),
        });
      }
      const tokens = record(data.tokens);
      if (tokens) {
        const cache = record(tokens.cache);
        const identity = {
          runtime: "opencode",
          backendSessionId,
          providerRecordId: event.id,
        } as const;
        const usage = state.usageProjector.project({
          ...identity,
          source: "opencode.v2",
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cacheRead: cache?.read,
          cacheWrite: cache?.write,
          inputIncludesCache: false,
          outputIncludesReasoning: false,
        });
        if (usage) {
          host.events.emit("runtime_event", usage);
          if (usage.kind === "telemetry" && usage.name === "token_usage") {
            const { input, cache } = usage.usage;
            if (input !== null || cache !== null) {
              const ctx = contextUsageTelemetry("opencode.step_ended", (input ?? 0) + (cache ?? 0));
              if (ctx) host.events.emit("runtime_event", ctx);
            }
          }
        }
        state.usageProjector.release(identity);
      }
      break;
    }
    case "session.next.step.failed":
      root.outcomes.push({
        seq,
        ok: false,
        code: codeFromError(data.error),
        message: messageFromError(data.error),
      });
      break;
    default:
      break;
  }
  host.scheduleEvaluation();
  return seq;
}
