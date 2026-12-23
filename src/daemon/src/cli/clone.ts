import type { Command } from "commander";
import { LOCAL_CLONES_PATH } from "../credentials/local-paths.js";
import { isValidLocalMachineId } from "../server/contract.js";
import { proxyAuthHeaders, resolveProxyEnv } from "./proxy-env.js";

export function registerCloneCommands(program: Command, output: (value: { success: unknown }) => void) {
  const clone = program
    .command("clone")
    .description("manage local clones in /.local/clones (list|create|delete|recover; 72h soft-delete, full local execution, cloud read-only, max 32 active)")
    .addHelpText(
      "after",
      [
        "",
        "Notes (see @alook-local-clones.md):",
        "  - Run `clone create --purpose \"...\"` (omit --backend and --model by default to inherit your own runtime/model), then send a lean `@handle` brief (msg_ref + goal/path) in /.local/clones or a /.local/clones/#N side thread.",
        "  - Only pass --backend <id> or --model <id> when your owner explicitly asks for a different backend/model (other backends may use separate paid quotas). Inspect available backends/models via `alook platform machine --backends` and `--models --backend <id>`.",
        "  - Messages sent to /.local/clones have no 1 KiB body cap (only cloud channels are capped at 1 KiB; text-only, no attachments).",
        "  - One clone per task: before `clone create`, prefer reusing a clone with similar context (if that clone was deleted within 72h, run `clone list --deleted` and `clone recover <handle>` to resume it).",
        "  - `clone delete <handle>` soft-deletes the clone (stops it and removes it from /.local/clones, keeping its handle and session context for 72h before automatic hard-delete); run `clone list --deleted` to list recoverable clones.",
        "  - Inspect active clones (handle, status, purpose, backend, model) with `alook clone list`.",
        "  - Cross-machine: pass `--machine <cm_id>` to `clone list|create|delete|recover` (run `alook platform machine --list` to list online machines) and chat in `/.local/<cm_id>` (or `/.local/<cm_id>/#N`).",
      ].join("\n"),
    )
    .exitOverride();

  const parseHandleArg = (handleParts: string[], subcommand: string): string => {
    const clean = handleParts.join(" ").trim().replace(/^@+/, "").trim();
    if (!clean) throw new Error(`clone ${subcommand} requires a clone handle`);
    return clean;
  };

  const resolveMachineQuery = (raw?: string): { query: string; isRemote: boolean } => {
    if (raw === undefined) return { query: "", isRemote: false };
    const clean = raw.trim();
    if (clean === "self") return { query: "?machine=self", isRemote: false };
    if (!isValidLocalMachineId(clean)) throw Object.assign(new Error('--machine must be "self" or a valid machine ID (cm_<id>)'), { code: "invalid_machine" });
    return { query: `?machine=${encodeURIComponent(clean)}`, isRemote: true };
  };

  const requestJson = async (
    endpointPath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    isRemote = false,
  ): Promise<unknown> => {
    const proxyEnv = resolveProxyEnv();
    if (!proxyEnv) throw new Error("clone commands require the running bot's local daemon proxy");
    const response = await fetch(`${proxyEnv.baseUrl}${endpointPath}`, {
      method,
      headers: proxyAuthHeaders(
        proxyEnv.voucher,
        body === undefined ? undefined : { "content-type": "application/json" },
      ),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(isRemote ? 35_000 : 15_000),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      throw new Error(`clone ${method.toLowerCase()} returned non-JSON (${response.status})`);
    }
    if (!response.ok) {
      const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
      const msg = typeof obj?.error === "string"
        ? obj.error
        : `clone ${method.toLowerCase()} failed (${response.status})`;
      const code = typeof obj?.code === "string" ? obj.code : undefined;
      const hint = typeof obj?.hint === "string" ? obj.hint : undefined;
      const platformDetails: Record<string, unknown> = {};
      if (obj?.availableBackends !== undefined) platformDetails.availableBackends = obj.availableBackends;
      if (obj?.lastError !== undefined) platformDetails.lastError = obj.lastError;
      throw Object.assign(
        new Error(msg),
        code ? { code } : {},
        hint ? { hint } : {},
        Object.keys(platformDetails).length > 0 ? { platformDetails } : {},
      );
    }
    return parsed;
  };

  const list = clone
    .command("list")
    .description("list active local clones in /.local/clones (or soft-deleted recoverable clones with --deleted)")
    .option("--deleted", "list soft-deleted clones recoverable within 72h")
    .option("--machine <id>", 'optional target machine ID ("self" or "cm_<id>")')
    .exitOverride();

  list.action(async () => {
    const opts = list.opts<{ deleted?: boolean; machine?: string }>();
    const target = resolveMachineQuery(opts.machine);
    const endpoint = `${opts.deleted ? `${LOCAL_CLONES_PATH}/deleted` : LOCAL_CLONES_PATH}${target.query}`;
    const parsed = (await requestJson(endpoint, "GET", undefined, target.isRemote)) as { clones?: unknown[] } | undefined;
    output({ success: { clones: parsed?.clones ?? [] } });
  });

  const create = clone
    .command("create")
    .description("spawn a local clone in /.local/clones (full local execution, cloud read-only)")
    .exitOverride()
    .requiredOption("--purpose <text>", "short description of why this clone is created")
    .option("--backend <id>", "override agent backend ID ONLY when your owner explicitly asks (omit by default to inherit host bot's backend; other backends may use separate paid quotas)")
    .option("--model <id>", "override full model ID ONLY when your owner explicitly asks (omit by default to inherit host bot's model, or use the selected backend's default when --backend is set)")
    .option("--machine <id>", 'optional target machine ID ("self" or "cm_<id>")');

  create.action(async () => {
    const opts = create.opts<{ purpose: string; backend?: string; model?: string; machine?: string }>();
    const target = resolveMachineQuery(opts.machine);
    if (opts.backend !== undefined && opts.backend.trim() === "") {
      throw Object.assign(new Error("--backend must be a non-empty backend ID"), { code: "invalid_backend" });
    }
    if (opts.model !== undefined && opts.model.trim() === "") {
      throw Object.assign(new Error("--model must be a non-empty model ID"), { code: "invalid_model" });
    }
    const created = await requestJson(`${LOCAL_CLONES_PATH}${target.query}`, "POST", {
      purpose: opts.purpose,
      ...(opts.backend !== undefined ? { backend: opts.backend } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    }, target.isRemote);
    output({ success: created });
  });

  const formatMutationResult = (parsed: unknown, action: "delete" | "recover", handle: string): unknown => {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { state?: unknown }).state === "queued") {
      const q = parsed as { requestId?: unknown; targetMachineId?: unknown; hint?: unknown };
      return {
        queued: true,
        action,
        handle,
        ...(typeof q.requestId === "string" ? { requestId: q.requestId } : {}),
        ...(typeof q.targetMachineId === "string" ? { targetMachineId: q.targetMachineId } : {}),
        ...(typeof q.hint === "string" ? { hint: q.hint } : {}),
      };
    }
    return parsed;
  };

  const del = clone
    .command("delete <handle...>")
    .description("soft-delete a local clone (stops it and removes it from /.local/clones; keeps handle and session context for 72h before automatic hard-delete; optional leading @ and spaced handles supported)")
    .option("--machine <id>", 'optional target machine ID ("self" or "cm_<id>")')
    .exitOverride();

  del.action(async (handleParts: string[]) => {
    const target = resolveMachineQuery(del.opts<{ machine?: string }>().machine);
    const clean = parseHandleArg(handleParts, "delete");
    const parsed = await requestJson(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}${target.query}`, "DELETE", undefined, target.isRemote);
    output({ success: formatMutationResult(parsed, "delete", clean) });
  });

  const recover = clone
    .command("recover <handle...>")
    .description("recover a soft-deleted local clone within 72h with its prior session context intact (optional leading @ and spaced handles supported)")
    .option("--machine <id>", 'optional target machine ID ("self" or "cm_<id>")')
    .exitOverride();

  recover.action(async (handleParts: string[]) => {
    const target = resolveMachineQuery(recover.opts<{ machine?: string }>().machine);
    const clean = parseHandleArg(handleParts, "recover");
    const parsed = await requestJson(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}/recover${target.query}`, "POST", undefined, target.isRemote);
    output({ success: formatMutationResult(parsed, "recover", clean) });
  });
}
