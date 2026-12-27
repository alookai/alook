import { execFileSync } from "child_process";
import { dirname, join } from "path";
import { SELF_HOSTED_PLAN_ID } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { SELF_HOSTED_DIR } from "./constants.js";
import { ensurePrivateDir } from "./secrets.js";
import { wranglerProcess } from "./wrangler.js";

const SELF_HOSTED_BOTS_MAX = 1000;
const SELF_HOSTED_MACHINES_MAX = 100;
const SELF_HOSTED_PAGES_MAX = 1000;

export const SELF_HOSTED_PLAN_SQL = [
  `UPDATE product_plan SET is_default = 0, updated_at = datetime('now') WHERE is_default = 1 AND id != '${SELF_HOSTED_PLAN_ID}';`,
  `INSERT INTO product_plan (id, display_name, is_default, is_active, sort_order) VALUES ('${SELF_HOSTED_PLAN_ID}', 'Self-Hosted', 1, 1, 5) ON CONFLICT(id) DO UPDATE SET display_name = 'Self-Hosted', is_default = 1, is_active = 1, updated_at = datetime('now');`,
  `INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json) VALUES ('${SELF_HOSTED_PLAN_ID}', 'bots.max', '${SELF_HOSTED_BOTS_MAX}'), ('${SELF_HOSTED_PLAN_ID}', 'machines.max', '${SELF_HOSTED_MACHINES_MAX}'), ('${SELF_HOSTED_PLAN_ID}', 'pages.max', '${SELF_HOSTED_PAGES_MAX}') ON CONFLICT(plan_id, entitlement_key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now');`,
  `UPDATE user_product_plan SET plan_id = '${SELF_HOSTED_PLAN_ID}', updated_at = datetime('now') WHERE plan_id != '${SELF_HOSTED_PLAN_ID}';`,
].join(" ");

export function runMigrations(): void {
  const apiDir = join(SELF_HOSTED_DIR, "api");
  const persistTo = join(SELF_HOSTED_DIR, "web", ".wrangler", "state");
  ensurePrivateDir(dirname(persistTo));
  ensurePrivateDir(persistTo);
  console.log("Running database migrations...");
  try {
    const wrangler = wranglerProcess(["d1", "migrations", "apply", "alook-app", "--local", "--persist-to", persistTo]);
    const output = execFileSync(wrangler.command, wrangler.args, {
      cwd: apiDir,
      env: sanitizeChildEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
    const text = output.toString();
    const applied = text.match(/(\d+) commands? executed successfully/g);
    if (applied) {
      const total = applied.reduce((sum, m) => sum + Number(m.match(/\d+/)?.[0] ?? 0), 0);
      console.log(`  ✓ ${total} migration commands applied`);
    } else if (text.includes("No migrations to apply")) {
      console.log("  ✓ Already up to date");
    } else {
      console.log("  ✓ Migrations complete");
    }
    const seedPlan = wranglerProcess([
      "d1",
      "execute",
      "alook-app",
      "--local",
      "--persist-to",
      persistTo,
      "--command",
      SELF_HOSTED_PLAN_SQL,
    ]);
    execFileSync(seedPlan.command, seedPlan.args, {
      cwd: apiDir,
      env: sanitizeChildEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = (err as { stderr?: Buffer }).stderr?.toString() ?? "";
    const stdout = (err as { stdout?: Buffer }).stdout?.toString() ?? "";
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    console.error(detail);
    if (
      process.platform === "win32"
      && /\bwrite EOF\b/i.test(`${detail}\n${stdout}`)
    ) {
      console.error(
        "Hint: On Windows, local Cloudflare Workers (workerd) require the Microsoft Visual C++ Redistributable (x64): https://aka.ms/vs/17/release/vc_redist.x64.exe",
      );
    }
    console.error("Error: failed to run migrations");
    process.exit(1);
  }
}
