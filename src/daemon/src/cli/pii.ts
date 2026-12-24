import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { Command } from "commander";
import { LOCAL_PII_PATH } from "../credentials/local-paths.js";
import { proxyAuthHeaders, resolveProxyEnv } from "./proxy-env.js";

export function registerPiiCommands(program: Command, output: (value: { success: unknown }) => void) {
  const pii = program.command("pii").description("inspect or append local privacy filters checked on outgoing messages, attachments, and images before leaving this machine (list|add; Home -> Privacy -> Privacy filters; AI model calls are outside this pipeline; owner manages enable/delete in Privacy; filter hits or errors block sending)").exitOverride();
  const request = async (input?: { action: "add"; name: string; description: string; source: string }) => {
    const proxyEnv = resolveProxyEnv();
    if (!proxyEnv) throw new Error("PII requires the running bot's local daemon proxy");
    const response = await fetch(`${proxyEnv.baseUrl}${LOCAL_PII_PATH}`, {
      method: input ? "POST" : "GET",
      headers: proxyAuthHeaders(proxyEnv.voucher, { "content-type": "application/json" }),
      ...(input ? { body: JSON.stringify(input) } : {}),
      signal: AbortSignal.timeout(5_000),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const rec = body && typeof body === "object" ? body as { code?: unknown; hint?: unknown } : null;
      const code = typeof rec?.code === "string" && rec.code ? rec.code : "PII_UNAVAILABLE";
      const hint = typeof rec?.hint === "string" && rec.hint ? rec.hint : undefined;
      throw Object.assign(new Error(code), { code, ...(hint ? { hint } : {}) });
    }
    const { PiiSnapshotSchema } = await import("@alook/shared");
    output({ success: PiiSnapshotSchema.parse(body) });
  };
  pii.command("list").description("show this bot's filters in execution order").exitOverride().action(() => request());
  const add = pii.command("add").description("append a pure sync TS default export (text: string) => boolean (true to block, false to allow); best practice: return true immediately on the first match via .includes() or non-global .test() (avoid global scans or string replacements); stores an immutable copy (do not edit daemon copies)").exitOverride()
    .requiredOption("--file <path>", "local TypeScript module (pure sync default export (text: string) => boolean; no imports, fs, network, or env access)")
    .requiredOption("--description <text>", "one sentence describing this filter");
  add.action(async () => {
    const options = add.opts<{ file: string; description: string }>();
    const { PII_SOURCE_MAX_BYTES } = await import("@alook/shared");
    if (statSync(options.file).size > PII_SOURCE_MAX_BYTES) throw new Error("PII_SOURCE_TOO_LARGE");
    await request({ action: "add", name: basename(options.file, extname(options.file)), description: options.description, source: readFileSync(options.file, "utf8") });
  });
}
