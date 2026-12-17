import type { Command } from "commander";
import { LOCAL_CLONES_PATH } from "../credentials/local-paths.js";
import { LOCAL_CLONES_REF } from "../server/contract.js";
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
        "  - Run `clone create --purpose \"...\"`, then send a lean `@handle` brief (msg_ref + goal/path) in /.local/clones or a /.local/clones/#N side thread.",
        "  - Messages sent to /.local/clones have no 1 KiB body cap (only cloud channels are capped at 1 KiB; text-only, no attachments).",
        "  - One clone per task: before `clone create`, prefer reusing a clone with similar context (if that clone was deleted within 72h, run `clone list --deleted` and `clone recover <handle>` to resume it).",
        "  - `clone delete <handle>` soft-deletes the clone (stops it and removes it from /.local/clones, keeping its handle and session context for 72h before automatic hard-delete); run `clone list --deleted` to list recoverable clones.",
        "  - Inspect active clones with `alook clone list` (reuses `channel member --channel /.local/clones`).",
      ].join("\n"),
    )
    .exitOverride();

  const parseHandleArg = (handleParts: string[], subcommand: string): string => {
    const clean = handleParts.join(" ").trim().replace(/^@+/, "").trim();
    if (!clean) throw new Error(`clone ${subcommand} requires a clone handle`);
    return clean;
  };

  const requestJson = async (endpointPath: string, method: "GET" | "POST" | "DELETE", body?: unknown): Promise<unknown> => {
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
      const msg = parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `clone ${method.toLowerCase()} failed (${response.status})`;
      const code = parsed && typeof parsed === "object" && typeof (parsed as { code?: unknown }).code === "string"
        ? (parsed as { code: string }).code
        : undefined;
      throw Object.assign(new Error(msg), code ? { code } : {});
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
    if (opts.deleted) {
      const parsed = (await requestJson(`${LOCAL_CLONES_PATH}/deleted`, "GET")) as { clones?: unknown[] } | undefined;
      output({ success: { clones: parsed?.clones ?? [] } });
      return;
    }
    const parsed = (await requestJson(
      `${LOCAL_CLONES_PATH}/members?ref=${encodeURIComponent(LOCAL_CLONES_REF)}`,
      "GET",
    )) as { members?: Array<{ handle: string; role?: string; status?: { text?: string } }> } | undefined;
    const clones = (parsed?.members ?? [])
      .filter((member) => member.role !== "owner")
      .map((member) => {
        const statusText = member.status?.text ?? "";
        const match = /^(working|idle):\s*(.*)$/s.exec(statusText);
        return {
          handle: member.handle,
          status: match ? match[1] : "idle",
          purpose: match ? match[2] : statusText,
        };
      });
    output({ success: { clones } });
  });

  const create = clone
    .command("create")
    .description("spawn a local clone in /.local/clones (full local execution, cloud read-only)")
    .exitOverride()
    .requiredOption("--purpose <text>", "short description of why this clone is created");

  create.action(async () => {
    const opts = create.opts<{ purpose: string }>();
    const created = await requestJson(LOCAL_CLONES_PATH, "POST", {
      purpose: opts.purpose,
    });
    output({ success: created });
  });

  const del = clone
    .command("delete <handle...>")
    .description("soft-delete a local clone (stops it and removes it from /.local/clones; keeps handle and session context for 72h before automatic hard-delete; optional leading @ and spaced handles supported)")
    .exitOverride();

  del.action(async (handleParts: string[]) => {
    const clean = parseHandleArg(handleParts, "delete");
    const deleted = await requestJson(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}`, "DELETE");
    output({ success: deleted });
  });

  const recover = clone
    .command("recover <handle...>")
    .description("recover a soft-deleted local clone within 72h with its prior session context intact (optional leading @ and spaced handles supported)")
    .exitOverride();

  recover.action(async (handleParts: string[]) => {
    const clean = parseHandleArg(handleParts, "recover");
    const recovered = await requestJson(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}/recover`, "POST");
    output({ success: recovered });
  });
}
