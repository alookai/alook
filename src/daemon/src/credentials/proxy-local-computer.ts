import type * as http from "node:http";
import type { ComputerDriver, ComputerErrorCode } from "@alook/computer-driver";
import { createDaemonComputerDriver } from "../cli/computer-driver-factory.js";
import type { InternalRegistration } from "./credential-broker.js";
import { readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";

const LOCAL_COMPUTER_BODY_MAX_BYTES = 1024 * 1024;
const MAX_ACTORS = 8;
const COMPUTER_READ_OPS = new Set([
  "capabilities", "permissions", "status", "listApps", "listWindows", "observe", "wait",
]);

const STATUS_GROUPS: ReadonlyArray<readonly [number, readonly ComputerErrorCode[]]> = [
  [400, ["invalid_argument"]],
  [403, ["permission_denied", "app_blocked", "security_prompt_blocked", "system_shortcut_blocked"]],
  [404, ["app_not_found", "window_not_found", "element_not_found"]],
  [408, ["action_timeout", "wait_timeout"]],
  [409, [
    "window_stale", "window_not_focused", "background_unavailable",
    "element_not_clickable", "element_not_enabled", "action_not_supported", "value_not_settable",
  ]],
  [501, ["unsupported_platform", "unsupported_capability"]],
  [503, ["helper_unavailable"]],
  [500, ["verification_failed", "screenshot_failed", "accessibility_error"]],
];

const STATUS_BY_CODE = new Map<string, number>(
  STATUS_GROUPS.flatMap(([status, codes]) => codes.map((code) => [code, status] as const)),
);

export type ComputerDriverFactory = () => ComputerDriver | Promise<ComputerDriver>;

export interface ComputerProxyController {
  execute(actorKey: string, command: { op: string; params?: unknown }): Promise<unknown>;
  dispose(): Promise<void>;
  isInitialized(): boolean;
}

export function createLazyComputerDriverController(
  factory: ComputerDriverFactory = () => createDaemonComputerDriver(),
  maxActors = MAX_ACTORS,
): ComputerProxyController {
  const actors = new Map<string, Promise<ComputerDriver>>();
  let disposed = false;

  const disposePending = async (pending: Promise<ComputerDriver>): Promise<void> => {
    const driver = await pending.catch(() => null);
    if (driver) await driver.dispose().catch(() => undefined);
  };

  const getDriver = (actorKey: string): Promise<ComputerDriver> => {
    if (disposed) {
      return Promise.reject(Object.assign(new Error("Daemon computer driver proxy is shutting down."), { code: "helper_unavailable" }));
    }
    const existing = actors.get(actorKey);
    if (existing) {
      actors.delete(actorKey);
      actors.set(actorKey, existing);
      return existing;
    }
    const created = Promise.resolve()
      .then(() => factory())
      .then(async (driver) => {
        if (!disposed) return driver;
        await driver.dispose().catch(() => undefined);
        throw Object.assign(new Error("Daemon computer driver proxy is shutting down."), { code: "helper_unavailable" });
      })
      .catch((err) => {
        if (actors.get(actorKey) === created) actors.delete(actorKey);
        throw err;
      });
    actors.set(actorKey, created);
    while (actors.size > maxActors) {
      const oldest = actors.keys().next().value;
      if (oldest === undefined) break;
      const evicted = actors.get(oldest)!;
      actors.delete(oldest);
      void disposePending(evicted);
    }
    return created;
  };

  return {
    isInitialized: () => actors.size > 0,
    execute: async (actorKey, command) => (await getDriver(actorKey)).execute(command),
    dispose: async () => {
      disposed = true;
      const entries = [...actors.values()];
      actors.clear();
      await Promise.allSettled(entries.map(disposePending));
    },
  };
}

export async function handleLocalComputerRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reg: InternalRegistration,
  controller: ComputerProxyController,
): Promise<void> {
  const fail = (status: number, code: ComputerErrorCode, error: string) => writeJson(res, status, { error, code });
  if (reg.clone?.remoteLocalOnly) {
    req.resume();
    return fail(403, "permission_denied", "Remote local clones cannot access host desktop automation.");
  }
  const raw = await readBoundedRawBody(req, LOCAL_COMPUTER_BODY_MAX_BYTES);
  if (res.destroyed || res.writableEnded) return;
  if (!raw.ok) {
    if (raw.reason === "too_large") fail(413, "invalid_argument", "Computer command payload exceeds size limit.");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body.toString("utf8"));
  } catch {
    return fail(400, "invalid_argument", "Computer command body must be valid JSON.");
  }
  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { op?: unknown; params?: unknown })
    : null;
  const op = typeof obj?.op === "string" ? obj.op.trim() : "";
  if (!op) return fail(400, "invalid_argument", "Computer command requires a JSON object with a non-empty string `op`.");
  if (!COMPUTER_READ_OPS.has(op) && !reg.capabilities.has("send")) {
    return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${op}".`);
  }
  const actorKey = reg.clone ? `clone:${reg.clone.parentAgentId}:${reg.clone.cloneHandle}` : (reg.agentId || "default");
  try {
    const result = await controller.execute(actorKey, { op, ...(obj?.params !== undefined ? { params: obj.params } : {}) });
    if (!res.destroyed && !res.writableEnded) writeJson(res, 200, { success: result });
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    const err = error as { message?: unknown; code?: unknown; hint?: unknown; details?: unknown };
    const code = typeof err?.code === "string" && STATUS_BY_CODE.has(err.code) ? err.code : "accessibility_error";
    const body: Record<string, unknown> = {
      error: typeof err?.message === "string" && err.message.trim() ? err.message : "Computer command failed.",
      code,
    };
    if (typeof err?.hint === "string" && err.hint.trim()) body.hint = err.hint;
    if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) body.details = err.details;
    writeJson(res, STATUS_BY_CODE.get(code) ?? 500, body);
  }
}
