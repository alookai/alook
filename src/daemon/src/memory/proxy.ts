import type { LocalRouteHandlerDef } from "../credentials/local-capability-host.js";
import { MEMORY_COMMIT_MAX_BYTES, validateMemoryCommit } from "./commit.js";

export interface LocalCommitResult {
  no: number;
  reset: boolean;
  resetSession?: () => Promise<void>;
}

const MEMORY_COMMIT_HTTP_MAX_BYTES = MEMORY_COMMIT_MAX_BYTES * 6 + 256;

function sanitizeCommitError(error: unknown): string {
  if (error instanceof SyntaxError) return "commit: invalid JSON";
  if (error instanceof Error && error.message.startsWith("commit: ")) return error.message;
  return "commit: failed";
}

export function createMemoryRoute(deps: {
  commit?: (
    identity: { agentId: string; launchId: string },
    input: { log: string; reset: boolean },
  ) => LocalCommitResult;
  onResetError?: (agentId: string, error: unknown) => void;
}): LocalRouteHandlerDef {
  return {
    id: "local.memoryCommit",
    body: { kind: "raw", maxBytes: MEMORY_COMMIT_HTTP_MAX_BYTES, rejectEncoded: true },
    preCheck: () => (deps.commit ? undefined : { status: 400, body: { error: "commit: daemon is not ready" } }),
    handler: (ctx) => {
      try {
        const input = validateMemoryCommit(JSON.parse((ctx.rawBody ?? Buffer.alloc(0)).toString("utf8")));
        if (ctx.res.destroyed) return { handled: true };
        const result = deps.commit!(ctx.reg, input);
        if (result.resetSession) {
          // The CLI flushes stdout and exits before closing its keep-alive socket.
          ctx.req.socket.once("close", () => {
            if (!ctx.res.writableFinished) return;
            void result.resetSession!().catch((error) => deps.onResetError?.(ctx.reg.agentId, error));
          });
        }
        return { status: 200, body: { committed: true, no: result.no, reset: result.reset } };
      } catch (error) {
        return { status: 400, body: { error: sanitizeCommitError(error) } };
      }
    },
  };
}
