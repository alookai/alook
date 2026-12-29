import type * as http from "node:http";
import type { URL } from "node:url";
import type { LocalTriggerManager } from "../triggers/manager.js";
import { LOCAL_TRIGGER_LIMITS as L, LocalTriggerError } from "../triggers/types.js";
import type { InternalRegistration } from "./credential-broker.js";
import { readBoundedJsonObject, writeJson } from "./proxy-body-helpers.js";
import type { MatchedProxyRoute } from "./route-policy.js";

const BODY_MAX_BYTES = L.sourceMaxBytes + 16 * 1024;

export interface LocalTriggersRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  reg: InternalRegistration;
  localTriggers: LocalTriggerManager | undefined;
  assertWriteAlive?: () => boolean;
}

const BODY_ERRORS = {
  too_large: [413, `Request body exceeds ${BODY_MAX_BYTES} byte limit`],
  aborted: [400, "Request body was aborted"],
  empty: [400, "Request body must be a JSON object"],
  invalid_json: [400, "Request body must be valid JSON"],
  not_object: [400, "Request body must be an object"],
} as const;

async function readJsonBody(req: http.IncomingMessage, allowEmpty = false): Promise<Record<string, unknown>> {
  const res = await readBoundedJsonObject(req, BODY_MAX_BYTES, allowEmpty);
  if (res.ok) return res.value;
  const [status, message] = BODY_ERRORS[res.reason];
  throw new LocalTriggerError("invalid_argument", status, message);
}

function opt<T extends "boolean" | "number" | "string">(
  obj: Record<string, unknown>, key: string, expected: T,
): (T extends "boolean" ? boolean : T extends "number" ? number : string) | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== expected) throw new LocalTriggerError("invalid_argument", 400, `${key} must be a ${expected}`);
  return value as never;
}

export async function handleLocalTriggersRoute(ctx: LocalTriggersRouteContext): Promise<void> {
  const { req, res, requestUrl, matched, reg, localTriggers, assertWriteAlive } = ctx;
  if (!localTriggers) {
    req.resume();
    return writeJson(res, 503, { error: "Local triggers service unavailable", code: "trigger_unavailable" });
  }
  try {
    const id = matched.params.id!;
    const route = matched.spec.id;
    const noBody = (status: number, body: unknown) => {
      req.resume();
      if (res.destroyed || res.writableEnded) return;
      writeJson(res, status, body);
    };
    if (route === "local.triggers.list") return noBody(200, localTriggers.status(reg.agentId));
    if (route === "local.triggers.detail") {
      const includeSource = requestUrl.searchParams.get("source") === "1";
      return noBody(200, localTriggers.status(reg.agentId, id, { includeSource }));
    }
    if (route === "local.triggers.stop") return noBody(200, { trigger: await localTriggers.stop(reg.agentId, id) });
    if (route === "local.triggers.delete") return noBody(200, await localTriggers.delete(reg.agentId, id));

    const b = await readJsonBody(req, route === "local.triggers.start" || route === "local.triggers.test");
    if (assertWriteAlive && !assertWriteAlive()) return;
    if (route === "local.triggers.add") {
      return writeJson(res, 201, {
        trigger: localTriggers.add(reg.agentId, {
          name: b.name as string, description: opt(b, "description", "string"), intervalSec: b.intervalSec as number,
          timeoutSec: opt(b, "timeoutSec", "number"), source: b.source as string, start: opt(b, "start", "boolean"),
        }),
      });
    }
    if (route === "local.triggers.update") {
      return writeJson(res, 200, {
        trigger: localTriggers.update(reg.agentId, id, {
          name: b.name as string | undefined, description: opt(b, "description", "string"),
          intervalSec: b.intervalSec as number | undefined, timeoutSec: opt(b, "timeoutSec", "number"),
          source: b.source as string | undefined, resetState: opt(b, "resetState", "boolean"),
        }),
      });
    }
    if (route === "local.triggers.start") {
      return writeJson(res, 200, {
        trigger: localTriggers.start(reg.agentId, id, { immediate: opt(b, "immediate", "boolean") }),
      });
    }
    const reqAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) reqAbort.abort();
    };
    res.once("close", onClose);
    try {
      const result = await localTriggers.test(reg.agentId, {
        ...(route === "local.triggers.test"
          ? { id } : { source: opt(b, "source", "string"), name: opt(b, "name", "string") }),
        timeoutSec: opt(b, "timeoutSec", "number"),
        deliver: opt(b, "deliver", "boolean"),
        commitState: opt(b, "commitState", "boolean"),
        signal: reqAbort.signal,
      });
      if (res.destroyed || res.writableEnded) return;
      return writeJson(res, 200, result);
    } finally {
      res.off("close", onClose);
    }
  } catch (error) {
    req.resume();
    if (res.destroyed || res.writableEnded) return;
    if (error instanceof LocalTriggerError) {
      return writeJson(res, error.status, {
        error: error.message, code: error.code, ...(error.hint ? { hint: error.hint } : {}),
      });
    }
    writeJson(res, 500, {
      error: error instanceof Error ? error.message : "Local trigger operation failed", code: "trigger_unavailable",
    });
  }
}
