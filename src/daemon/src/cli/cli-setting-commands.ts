import type { Command } from "commander";
import { MEMORY_COMMIT_MAX_BYTES, validateMemoryCommit } from "../memory/commit.js";
import type { NotificationSettingCliLevel } from "../server/contract.js";
import { parseRef } from "../server/contract.js";
import { parseNameAndTag } from "@alook/shared/lib/discriminator";
import { MAX_PROFILE_ABOUT_LENGTH } from "@alook/shared/constants/community";
import { silentCommand } from "./command-helpers.js";
import {
  CliError,
  type CliInputStream,
  contentTypeFromFilename,
  createJsonAction,
  getApi,
  printEnvelope,
  readLiteralInput,
} from "./cli-runtime.js";

async function cmdSettingProfile(opts: Record<string, unknown>): Promise<unknown> {
  const bio = opts.setBio as string | undefined;
  const avatarPath = opts.setAvatar as string | undefined;
  if (bio === undefined && avatarPath === undefined) {
    throw new CliError("setting profile: --set-bio <text> or --set-avatar <path> is required");
  }
  if (bio !== undefined && bio.length > MAX_PROFILE_ABOUT_LENGTH) {
    throw new CliError(`setting profile: bio must be ≤ ${MAX_PROFILE_ABOUT_LENGTH} characters`);
  }

  let avatar: { filename: string; contentType: string; data: Uint8Array } | undefined;
  if (avatarPath !== undefined) {
    const fs = await import("fs/promises");
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(avatarPath);
    } catch (err) {
      throw new CliError(`setting profile: cannot read avatar: ${(err as Error).message}`);
    }
    const pathMod = await import("path");
    const filename = pathMod.basename(avatarPath);
    const contentType = contentTypeFromFilename(filename);
    try {
      const { prepareCliAvatarUpload } = await import("./avatar-image.js");
      avatar = await prepareCliAvatarUpload(filename, bytes, contentType);
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  }

  const api = getApi();
  // updateProfile owns per-step retries so a successful avatar is never
  // replayed merely because the following bio step failed transiently.
  return api.updateProfile({
    ...(bio !== undefined ? { bio } : {}),
    ...(avatar ? { avatar } : {}),
  });
}

const VALID_NOTIFICATION_CLI_LEVELS = new Set<NotificationSettingCliLevel>([
  "all",
  "mentions",
  "nothing",
  "default",
]);

function validateNotificationTargetRef(target: string): string {
  const trimmed = target.trim();
  if (!trimmed.startsWith("/")) {
    throw new CliError(
      "setting notification: --target must be /<server#0042>, /<server#0042>/<channel>, /<server#0042>/<channel>/#N, /.dm/<peer#0042>, /.group/<id>, or /.work/<id>",
    );
  }
  const rest = trimmed.slice(1);
  if (!rest.includes("/")) {
    if (!parseNameAndTag(rest)) {
      throw new CliError("setting notification: server target must use /<name#0042>");
    }
    return trimmed;
  }
  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(trimmed);
  } catch (err) {
    throw new CliError(`setting notification: ${(err as Error).message}`);
  }
  if (!parsed.channel) {
    throw new CliError("setting notification: channel ref must include a non-empty channel name");
  }
  if (parsed.seq !== undefined) {
    throw new CliError("setting notification: --target must be a server, channel, thread, or DM ref, not a message ref");
  }
  return trimmed;
}

async function cmdSettingNotification(opts: Record<string, unknown>): Promise<unknown> {
  const rawTarget = opts.target as string | undefined;
  if (!rawTarget) {
    throw new CliError("setting notification: --target <ref> is required");
  }
  const target = validateNotificationTargetRef(rawTarget);
  const rawLevel = opts.level as string | undefined;
  const api = getApi();

  if (rawLevel === undefined) {
    if (!api.getNotificationSetting) {
      throw new CliError("setting notification is not supported by this server API");
    }
    return api.getNotificationSetting({ target });
  }

  if (!VALID_NOTIFICATION_CLI_LEVELS.has(rawLevel as NotificationSettingCliLevel)) {
    throw new CliError("setting notification: --level must be one of all, mentions, nothing, default");
  }
  if (!api.setNotificationSetting) {
    throw new CliError("setting notification is not supported by this server API");
  }
  return api.setNotificationSetting({ target, level: rawLevel as NotificationSettingCliLevel });
}

async function cmdCommit(opts: Record<string, unknown>, stdin: CliInputStream): Promise<unknown> {
  const log = await readLiteralInput({
    command: "commit",
    stdinSelected: opts.stdin === true,
    stdin,
    filePath: opts.file as string | undefined,
    fileOption: "--file <file>",
    maxBytes: MEMORY_COMMIT_MAX_BYTES,
  });
  const request = validateMemoryCommit({ log, reset: opts.reset !== false });
  return await getApi().commit(request);
}

export function registerSettingCommands(program: Command, stdin: CliInputStream): void {
  const jsonAction = createJsonAction(program);
  const setting = silentCommand(
    program,
    "setting",
    "manage your public bio/avatar (profile) and per-target notification levels (notification)",
  );

  silentCommand(setting, "profile", "update or clear your public bio and/or upload an avatar (at least one flag is required)")
    .option("--set-bio <text>", `set public bio (max ${MAX_PROFILE_ABOUT_LENGTH} chars); pass an empty string "" to clear it`)
    .option("--set-avatar <path>", "upload a png, jpeg, webp, or gif avatar")
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        '  alook setting profile --set-bio "Backend reviewer and release engineer."',
        '  alook setting profile --set-bio ""',
        "  alook setting profile --set-avatar /path/to/avatar.png",
      ].join("\n"),
    )
    .action(jsonAction(cmdSettingProfile));

  silentCommand(setting, "notification", "inspect or update your notification level for a server, channel, thread, DM, group chat, or Workbench thread")
    .option("--target <ref>", "target ref: /<server#0042>, /<server#0042>/<channel>, /<server#0042>/<channel>/#N, /.dm/<peer#0042>, /.group/<id>, or /.work/<id>")
    .option("--level <level>", "new level: all | mentions | nothing | default (omit to inspect current setting)")
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        '  alook setting notification --target "/demo#1234/general"',
        '  alook setting notification --target "/demo#1234/general" --level mentions',
      ].join("\n"),
    )
    .action(jsonAction(cmdSettingNotification));

  silentCommand(program, "commit", "record memory review in .commits.jsonl, then reset; log max 10 KiB UTF-8")
    .option("--file <file>", "read the required memory-review log from a UTF-8 file (mutually exclusive with --stdin)")
    .option("--stdin", "read the required log from piped stdin (max 10 KiB UTF-8; mutually exclusive with --file)")
    .option("--no-reset", "record the review and continue the current session")
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Run ONLY when asked to review memory or reset; never run proactively and never edit .commits.jsonl directly.",
        "  - Read @alook-memory.md before consolidating memory.md and experiences/.",
        "",
        "Examples:",
        "  alook commit --stdin <<'EOF'",
        "  Consolidated corrections from recent sessions into memory.md and experiences/.",
        "  EOF",
        "  alook commit --no-reset --file /path/to/review-log.md",
      ].join("\n"),
    )
    .action(async function (this: Command) {
      printEnvelope({ success: await cmdCommit(this.opts(), stdin) });
    });
}
