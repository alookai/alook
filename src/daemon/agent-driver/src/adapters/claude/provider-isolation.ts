/**
 * Claude provider isolation.
 *
 * When an agent is configured with a *custom* Anthropic-compatible provider
 * (custom `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`), we must not let it read
 * or write the host user's global `~/.claude` config. We give it a private HOME
 * and CLAUDE_CONFIG_DIR under `.alook/claude-provider/`, symlinking the host's
 * skills/commands so they remain available.
 *
 * No custom provider ⇒ empty env (use the host's normal Claude config).
 */
import * as fs from "fs";
import * as path from "path";
import type { AdapterLaunchContext } from "../../internal/adapter.js";
import { resolveTransportStateDir } from "../../internal/cli-transport.js";

export function buildClaudeProviderIsolationEnv(ctx: AdapterLaunchContext): NodeJS.ProcessEnv {
  const provider = ctx.config.runtimeConfig && "provider" in ctx.config.runtimeConfig
    ? ctx.config.runtimeConfig.provider
    : undefined;
  const hasCustomProvider = provider?.kind === "custom_endpoint";
  if (!hasCustomProvider) return {};

  const root = ctx.instructionDelivery === "append_only"
    ? path.join(resolveTransportStateDir(ctx), "claude-provider")
    : path.join(ctx.workingDirectory, ".alook", "claude-provider");
  const home = path.join(root, "home");
  const configDir = path.join(home, ".claude");
  fs.mkdirSync(configDir, { recursive: true });

  const hostClaude = path.join(process.env.HOME || ".", ".claude");
  for (const sub of ["skills", "commands"]) {
    const target = path.join(hostClaude, sub);
    const link = path.join(configDir, sub);
    try {
      if (fs.existsSync(target) && !fs.existsSync(link)) fs.symlinkSync(target, link);
    } catch {

    }
  }

  return {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
  };
}
