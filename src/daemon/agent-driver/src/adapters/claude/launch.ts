/**
 * Claude Code launch configuration — args, command resolution, and spawn spec.
 *
 * Claude is run in full stream-json mode (`--input-format stream-json
 * --output-format stream-json --include-partial-messages`). That is precisely
 * what makes same-turn steering possible: stdin is a long-lived NDJSON channel
 * onto which new user messages can be appended at safe boundaries.
 */
import type { AdapterLaunchConfig } from "../../internal/adapter.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import {
  assertSafeDriverArg,
  SAFE_DISALLOWED_TOOLS_ARG_RE,
  SAFE_EFFORT_ARG_RE,
  SAFE_MODEL_ARG_RE,
  SAFE_SESSION_ID_ARG_RE,
} from "../../internal/probe.js";

/** Tools the host disables by default — runtime-native scheduling/plan tools that
 *  would bypass the host's reminder/task model. Overridable via
 *  `launchRuntimeFields.disallowedTools`. */
const CLAUDE_DISALLOWED_TOOLS = "EnterPlanMode,ExitPlanMode,ScheduleWakeup,CronCreate,CronList,CronDelete";

export const CLAUDE_ROOT_NOT_ALLOWED_CODE = "claude_root_not_allowed";
export const CLAUDE_ROOT_BLOCKED_MESSAGE =
  "Claude Code cannot run as root (uid=0) with --dangerously-skip-permissions. "
  + "Run the Alook daemon as a non-root user, or set IS_SANDBOX=1 inside an isolated container or sandbox.";

export function isExplicitSandboxEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env.IS_SANDBOX?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export function isClaudeRootBlocked(
  env: Readonly<Record<string, string | undefined>> = process.env,
  geteuid: (() => number) | undefined = typeof process.geteuid === "function" ? () => process.geteuid!() : undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== "win32" && typeof geteuid === "function" && geteuid() === 0 && !isExplicitSandboxEnv(env);
}

export function buildClaudeArgs(config: AdapterLaunchConfig, appendSystemPrompt?: string): string[] {
  const f = resolveLaunchFieldsOrDefault(config.runtimeConfig);
  const args = [
    "--allow-dangerously-skip-permissions",
    "--dangerously-skip-permissions",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--replay-user-messages",
    "--include-partial-messages",
  ];
  const disallowed = f.disallowedTools === undefined ? CLAUDE_DISALLOWED_TOOLS : f.disallowedTools;
  if (disallowed) {
    args.push("--disallowed-tools", assertSafeDriverArg("disallowedTools", disallowed, SAFE_DISALLOWED_TOOLS_ARG_RE));
  }
  const trimmedAppend = appendSystemPrompt?.trim();
  if (trimmedAppend) args.push(`--append-system-prompt=${trimmedAppend}`);
  if (f.model) args.push("--model", assertSafeDriverArg("model", f.model, SAFE_MODEL_ARG_RE));
  if (f.reasoningEffort) args.push("--effort", assertSafeDriverArg("reasoningEffort", f.reasoningEffort, SAFE_EFFORT_ARG_RE));
  if (f.fastMode) args.push("--settings", '{"fastMode":true}');
  if (config.sessionId) args.push("--resume", assertSafeDriverArg("sessionId", config.sessionId, SAFE_SESSION_ID_ARG_RE));
  return args;
}
