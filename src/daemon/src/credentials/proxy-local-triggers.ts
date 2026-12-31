import type { LocalTriggerManager } from "../triggers/manager.js";
import { LOCAL_TRIGGER_LIMITS as L, LocalTriggerError } from "../triggers/types.js";
import type {
  LocalBodyPolicy,
  LocalRouteContext,
  LocalRouteHandlerDef,
  LocalRouteResult,
} from "./local-capability-host.js";
import { LocalHttpError } from "./proxy-body-helpers.js";

const BODY_MAX_BYTES = L.sourceMaxBytes + 16 * 1024;
const UNAVAILABLE: LocalRouteResult = {
  status: 503,
  body: { error: "Local triggers service unavailable", code: "trigger_unavailable" },
};

function opt<T extends "boolean" | "number" | "string">(
  obj: Record<string, unknown>,
  key: string,
  expected: T,
): (T extends "boolean" ? boolean : T extends "number" ? number : string) | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== expected) {
    throw new LocalTriggerError("invalid_argument", 400, `${key} must be a ${expected}`);
  }
  return value as never;
}

export function createTriggerRoutes(localTriggers?: LocalTriggerManager): LocalRouteHandlerDef[] {
  const route = (
    id: string,
    body: LocalBodyPolicy,
    fn: (mgr: LocalTriggerManager, ctx: LocalRouteContext) => Promise<LocalRouteResult> | LocalRouteResult,
  ): LocalRouteHandlerDef => ({
    id,
    body,
    preCheck: () => (localTriggers ? undefined : UNAVAILABLE),
    handler: async (ctx) => {
      try {
        return await fn(localTriggers!, ctx);
      } catch (err) {
        if (err instanceof LocalHttpError || err instanceof LocalTriggerError) throw err;
        throw new LocalHttpError(
          500, "trigger_unavailable", err instanceof Error ? err.message : "Local trigger operation failed",
        );
      }
    },
  });

  const strict: LocalBodyPolicy = { kind: "json", maxBytes: BODY_MAX_BYTES, rejectEncoded: true };
  const optJson: LocalBodyPolicy = { kind: "json", maxBytes: BODY_MAX_BYTES, allowEmpty: true, rejectEncoded: true };
  const sharedFields = (b: Record<string, unknown>) => ({
    description: opt(b, "description", "string"),
    timeoutSec: opt(b, "timeoutSec", "number"),
    name: b.name as string,
    intervalSec: b.intervalSec as number,
    source: b.source as string,
  });
  const runTest = (withId: boolean) => async (mgr: LocalTriggerManager, ctx: LocalRouteContext) => ({
    status: 200,
    body: await mgr.test(ctx.reg.agentId, {
      ...(withId
        ? { id: ctx.params.id! }
        : { source: opt(ctx.body, "source", "string"), name: opt(ctx.body, "name", "string") }),
      timeoutSec: opt(ctx.body, "timeoutSec", "number"),
      deliver: opt(ctx.body, "deliver", "boolean"),
      commitState: opt(ctx.body, "commitState", "boolean"),
      signal: ctx.signal,
    }),
  });

  return [
    route("local.triggers.list", { kind: "none" }, (m, c) => ({ status: 200, body: m.status(c.reg.agentId) })),
    route("local.triggers.add", strict, (m, c) => ({
      status: 201,
      body: { trigger: m.add(c.reg.agentId, { ...sharedFields(c.body), start: opt(c.body, "start", "boolean") }) },
    })),
    route("local.triggers.testDraft", strict, runTest(false)),
    route("local.triggers.detail", { kind: "none" }, (m, c) => ({
      status: 200,
      body: m.status(c.reg.agentId, c.params.id!, { includeSource: c.requestUrl.searchParams.get("source") === "1" }),
    })),
    route("local.triggers.update", strict, (m, c) => ({
      status: 200,
      body: {
        trigger: m.update(c.reg.agentId, c.params.id!, {
          ...sharedFields(c.body),
          resetState: opt(c.body, "resetState", "boolean"),
        }),
      },
    })),
    route("local.triggers.delete", { kind: "none" }, async (m, c) => ({
      status: 200, body: await m.delete(c.reg.agentId, c.params.id!),
    })),
    route("local.triggers.start", optJson, (m, c) => ({
      status: 200,
      body: { trigger: m.start(c.reg.agentId, c.params.id!, { immediate: opt(c.body, "immediate", "boolean") }) },
    })),
    route("local.triggers.stop", { kind: "none" }, async (m, c) => ({
      status: 200, body: { trigger: await m.stop(c.reg.agentId, c.params.id!) },
    })),
    route("local.triggers.test", optJson, runTest(true)),
  ];
}
