import type { Command } from "commander";
import { LOCAL_CLONES_PATH } from "../credentials/local-paths.js";
import { proxyAuthHeaders, resolveProxyEnv } from "./proxy-env.js";

export function registerCloneCommands(program: Command, output: (value: { success: unknown }) => void) {
  const clone = program
    .command("clone")
    .description("create or delete local clones of this bot in /.local/clones (create|delete; full local execution, cloud read-only, max 32 active)")
    .addHelpText(
      "after",
      [
        "",
        "Notes (see @alook-local-clones.md):",
        "  - Open a per-task thread in /.local/clones before creating a clone, then hand off context in /.local/clones/#N.",
        "  - One clone per task: keep reusing it across milestones until the task is closed, then run `clone delete <handle>`.",
        "  - Inspect active clones with `alook channel member --channel /.local/clones`.",
      ].join("\n"),
    )
    .exitOverride();

  const request = async (endpointPath: string, method: "POST" | "DELETE", body?: unknown) => {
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
    output({ success: parsed });
  };

  const create = clone
    .command("create")
    .description("spawn a local clone in /.local/clones (full local execution, cloud read-only)")
    .exitOverride()
    .requiredOption("--purpose <text>", "short description of why this clone is created");

  create.action(async () => {
    const opts = create.opts<{ purpose: string }>();
    await request(LOCAL_CLONES_PATH, "POST", {
      purpose: opts.purpose,
    });
  });

  const del = clone
    .command("delete <handle>")
    .description("stop a local clone and remove it from /.local/clones")
    .exitOverride();

  del.action(async (handle: string) => {
    const clean = handle.trim();
    if (!clean) throw new Error("clone delete requires a clone handle");
    await request(`${LOCAL_CLONES_PATH}/${encodeURIComponent(clean)}`, "DELETE");
  });
}
