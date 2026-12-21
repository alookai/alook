import type * as http from "node:http";
import type { ComputerDriver, ComputerErrorCode } from "@alook/computer-driver";
import { createDaemonComputerDriver } from "../cli/computer-driver-factory.js";
import { readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";

const LOCAL_COMPUTER_BODY_MAX_BYTES = 1024 * 1024;

export type ComputerDriverFactory = () => ComputerDriver | Promise<ComputerDriver>;

export interface ComputerProxyController {
  execute(command: { op: string; params?: unknown }): Promise<unknown>;
  dispose(): Promise<void>;
  isInitialized(): boolean;
}

const COMPUTER_ERROR_HTTP_STATUS: Readonly<Record<ComputerErrorCode, number>> = {
  invalid_argument: 400,
  permission_denied: 403,
  app_blocked: 403,
  security_prompt_blocked: 403,
  system_shortcut_blocked: 403,
  app_not_found: 404,
  window_not_found: 404,
  element_not_found: 404,
  action_timeout: 408,
  wait_timeout: 408,
  window_stale: 409,
  window_not_focused: 409,
  background_unavailable: 409,
  element_not_clickable: 409,
  element_not_enabled: 409,
  action_not_supported: 409,
  value_not_settable: 409,
  unsupported_platform: 501,
  unsupported_capability: 501,
  helper_unavailable: 503,
  verification_failed: 500,
  screenshot_failed: 500,
  accessibility_error: 500,
};

export function computerErrorToHttpStatus(code: string): number {
  return (COMPUTER_ERROR_HTTP_STATUS as Readonly<Record<string, number>>)[code] ?? 500;
}

export function createLazyComputerDriverController(
  factory: ComputerDriverFactory = () => createDaemonComputerDriver(),
): ComputerProxyController {
  let driver: ComputerDriver | null = null;
  let driverPromise: Promise<ComputerDriver> | null = null;
  let disposed = false;

  const ensureDriver = async (): Promise<ComputerDriver> => {
    if (disposed) {
      throw Object.assign(new Error("Daemon computer driver proxy is shutting down."), {
        code: "helper_unavailable",
      });
    }
    if (driver) return driver;
    if (!driverPromise) {
      driverPromise = Promise.resolve()
        .then(() => factory())
        .then(async (created) => {
          if (disposed) {
            await created.dispose().catch(() => undefined);
            throw Object.assign(new Error("Daemon computer driver proxy is shutting down."), {
              code: "helper_unavailable",
            });
          }
          driver = created;
          return created;
        })
        .catch((err) => {
          driverPromise = null;
          throw err;
        });
    }
    return driverPromise;
  };

  return {
    isInitialized: () => driver !== null || driverPromise !== null,
    execute: async (command) => {
      const instance = await ensureDriver();
      return instance.execute(command);
    },
    dispose: async () => {
      disposed = true;
      const pending = driverPromise;
      const current = driver;
      driver = null;
      driverPromise = null;
      if (current) {
        await current.dispose();
        return;
      }
      if (pending) {
        const resolved = await pending.catch(() => null);
        if (resolved) await resolved.dispose();
      }
    },
  };
}

function serializeComputerRouteError(error: unknown): {
  status: number;
  body: Record<string, unknown>;
} {
  const err = error as {
    message?: unknown;
    code?: unknown;
    hint?: unknown;
    details?: unknown;
  };
  const message =
    typeof err?.message === "string" && err.message.trim().length > 0
      ? err.message
      : "Computer command failed.";
  const code = typeof err?.code === "string" && err.code.trim().length > 0 ? err.code : "accessibility_error";
  const body: Record<string, unknown> = { error: message, code };
  if (typeof err?.hint === "string" && err.hint.trim().length > 0) body.hint = err.hint;
  if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) {
    body.details = err.details;
  }
  return { status: computerErrorToHttpStatus(code), body };
}

export async function handleLocalComputerRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  controller: ComputerProxyController,
): Promise<void> {
  const raw = await readBoundedRawBody(req, LOCAL_COMPUTER_BODY_MAX_BYTES);
  if (res.destroyed || res.writableEnded) return;
  if (!raw.ok) {
    if (raw.reason === "too_large") {
      writeJson(res, 413, { error: "Computer command payload exceeds size limit.", code: "invalid_argument" });
    }
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body.toString("utf8"));
  } catch {
    writeJson(res, 400, {
      error: "Computer command body must be valid JSON.",
      code: "invalid_argument",
    });
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    writeJson(res, 400, {
      error: "Computer command payload must be a JSON object with an `op` field.",
      code: "invalid_argument",
    });
    return;
  }
  const { op, params } = parsed as { op?: unknown; params?: unknown };
  if (typeof op !== "string" || op.trim().length === 0) {
    writeJson(res, 400, {
      error: "Computer command requires a non-empty string `op`.",
      code: "invalid_argument",
    });
    return;
  }

  try {
    const result = await controller.execute({
      op: op.trim(),
      ...(params !== undefined ? { params } : {}),
    });
    if (!res.destroyed && !res.writableEnded) {
      writeJson(res, 200, { success: result });
    }
  } catch (error) {
    if (!res.destroyed && !res.writableEnded) {
      const { status, body: errBody } = serializeComputerRouteError(error);
      writeJson(res, status, errBody);
    }
  }
}
