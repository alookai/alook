import type { Command } from "commander";
import { LOCAL_CLONES_PATH } from "../credentials/local-paths.js";
import { resolveTargetArg } from "./cli-runtime.js";
import { proxyAuthHeaders, resolveProxyEnv } from "./proxy-env.js";

export function registerCloneCommands(program: Command, output: (value: { success: unknown }) => void) {
  const clone = program
    .command("clone")
    .description(
      "manage local clones in /.local/clones "
      + "(list|create|delete|recover; 72h soft-delete, full local execution, scoped owner DM & cloud reads, max 32 active)",
    )
    .addHelpText(
      "after",
      [
        "",
        "Notes (see @alook-local-clones.md):",
        "  - Run `clone create --purpose \"...\"` (returns `ownerDmRef`/`ownerDmChannelId`; omit --backend and "
        + "--model by default to inherit your own runtime/model), then send a lean `@handle` brief (msg_ref + "
        + "goal/path) in /.local/clones or a /.local/clones/#N side thread.",
        "  - Only pass --backend <id> or --model <id> when your owner explicitly asks for a different backend/model (other backends may use separate paid quotas). Inspect available backends/models via `alook platform machine --backends` and `--models --backend <id>`.",
        "  - Messages sent to /.local/clones have no 1 KiB body cap (only cloud channels are capped at 1 KiB; text-only, no attachments).",
        "  - One clone per task: before `clone create`, prefer reusing a clone with similar context (if that clone was deleted within 72h, run `clone list --deleted` and `clone recover --handle <handle>` to resume it).",
        "  - `clone delete --handle <handle>` soft-deletes the clone, deletes its Owner DM thread, and keeps "
        + "its handle and session context for 72h before automatic hard-delete (`clone recover` creates a fresh "
        + "Owner DM thread); run `clone list --deleted` to list recoverable clones.",
        "  - Inspect active clones (handle, status, purpose, ownerDmRef, backend, model) with `alook clone list`.",
      ].join("\n"),
    )
    .exitOverride();

  const normalizeHandle = (raw?: string): string => (raw ?? "").trim().replace(/^@+/, "").trim();
  const parseHandleArg = (handleParts: string[], flagHandle: string | undefined, subcommand: string): string =>
    resolveTargetArg(normalizeHandle(handleParts.join(" ")), normalizeHandle(flagHandle), "--handle", `clone ${subcommand}`);

  const requestJson = async (
    endpointPath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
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
      signal: AbortSignal.timeout(15_000),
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
    .exitOverride();

  list.action(async () => {
    const opts = list.opts<{ deleted?: boolean }>();
    const endpoint = opts.deleted ? `${LOCAL_CLONES_PATH}/deleted` : LOCAL_CLONES_PATH;
    const parsed = (await requestJson(endpoint, "GET")) as { clones?: unknown[] } | undefined;
    output({ success: { clones: parsed?.clones ?? [] } });
  });

  const create = clone
    .command("create")
    .description("spawn a local clone in /.local/clones (full local execution, scoped owner DM & cloud reads)")
    .exitOverride()
    .requiredOption("--purpose <text>", "short description of why this clone is created")
    .option("--backend <id>", "override agent backend ID ONLY when your owner explicitly asks (omit by default to inherit host bot's backend; other backends may use separate paid quotas)")
    .option("--model <id>", "override full model ID ONLY when your owner explicitly asks (omit by default to inherit host bot's model, or use the selected backend's default when --backend is set)");

  create.action(async () => {
    const opts = create.opts<{ purpose: string; backend?: string; model?: string }>();
    if (opts.backend !== undefined && opts.backend.trim() === "") {
      throw Object.assign(new Error("--backend must be a non-empty backend ID"), { code: "invalid_backend" });
    }
    if (opts.model !== undefined && opts.model.trim() === "") {
      throw Object.assign(new Error("--model must be a non-empty model ID"), { code: "invalid_model" });
    }
    const created = await requestJson(LOCAL_CLONES_PATH, "POST", {
      purpose: opts.purpose,
      ...(opts.backend !== undefined ? { backend: opts.backend } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    });
    output({ success: created });
  });

  const del = clone
    .command("delete [handle...]")
    .description(
      "soft-delete a local clone and delete its Owner DM thread (stops it, removes it from /.local/clones, "
      + "keeps handle and session context for 72h; pass --handle <handle> or positional handle)",
    )
    .option("--handle <handle>", "clone handle to soft-delete (e.g. Name#1234#5678)")
    .exitOverride();

  del.action(async (handleParts: string[]) => {
    const opts = del.opts<{ handle?: string }>();
    const clean = parseHandleArg(handleParts, opts.handle, "delete");
    output({ success: await requestJson(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}`, "DELETE") });
  });

  const recover = clone
    .command("recover [handle...]")
    .description(
      "recover a soft-deleted local clone within 72h with its prior session context intact and a fresh "
      + "Owner DM thread (pass --handle <handle> or positional handle)",
    )
    .option("--handle <handle>", "clone handle to recover (e.g. Name#1234#5678)")
    .exitOverride();

  recover.action(async (handleParts: string[]) => {
    const opts = recover.opts<{ handle?: string }>();
    const clean = parseHandleArg(handleParts, opts.handle, "recover");
    output({ success: await requestJson(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}/recover`, "POST") });
  });
}
