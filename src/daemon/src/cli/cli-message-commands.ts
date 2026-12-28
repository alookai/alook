import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
} from "@alook/shared/constants/community";
import type { Command } from "commander";
import { parseFullMessageRef, parseRef } from "../server/contract.js";
import { formatAgentMessages } from "../util/agent-message.js";
import { withTransientMutationRetry } from "./transient-mutation-retry.js";
import { silentCommand } from "./command-helpers.js";
import {
  CliError,
  type CliInputStream,
  agentId,
  contentTypeFromFilename,
  createJsonAction,
  getApi,
} from "./cli-runtime.js";
import { registerMessageForwardCommand } from "./cli-message-forward.js";
import { registerMessageSendCommand } from "./cli-message-send.js";
import { ensurePrivateDir } from "./private-json-file.js";

function assertAttachmentSizeWithinLimit(size: number, maxBytes: number): void {
  if (size > maxBytes) {
    throw new CliError(`message attachment upload: file too large — ${size} bytes, max ${maxBytes}`);
  }
}

function parseMessagePropertyJson(command: string, raw: unknown): unknown {
  if (typeof raw !== "string") throw new CliError(`${command}: --json <json> is required`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError(`${command}: --json must be valid JSON`);
  }
}

function parseMessageTarget(command: string, target: string): { channel: string; seq: number } {
  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(target);
  } catch (err) {
    throw new CliError(`${command}: ${(err as Error).message}`);
  }

  const full = parseFullMessageRef(target);
  if (!full || parsed.seq === undefined) {
    const err = new CliError(`${command} needs a ref with a seq (e.g. ${target}#42)`);
    (err as { hint?: string }).hint =
      "pass --target /<server>/<channel>#N, /<server>/<channel>/#N#M for thread reply, /.dm/<peer>#N, or /.group/<id>#N";
    throw err;
  }

  return { channel: full.channelRef, seq: full.seq };
}

async function cmdMessagePropertySet(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const target = opts.target as string;
  if (!target) throw new CliError("message property set: --target <ref> is required");
  const request = parseMessageTarget("message property set", target);
  const property = parseMessagePropertyJson("message property set", opts.json);
  const result = await withTransientMutationRetry(() => api.messagePropertySet({ ...request, property }));
  return { target, ...result };
}

async function cmdMessagePropertyList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const target = opts.target as string;
  if (!target) throw new CliError("message property list: --target <ref> is required");
  const request = parseMessageTarget("message property list", target);
  const result = await api.messagePropertyList(request);
  return { target, ...result };
}

async function cmdMessagePropertyRemove(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const target = opts.target as string;
  if (!target) throw new CliError("message property remove: --target <ref> is required");
  const request = parseMessageTarget("message property remove", target);
  const property = parseMessagePropertyJson("message property remove", opts.json);
  const result = await withTransientMutationRetry(() => api.messagePropertyRemove({ ...request, property }));
  return { target, ...result };
}

async function cmdMessageMarkList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const { marked } = await api.listMarks({ agentId: agentId(opts) });
  return { marked: formatAgentMessages(marked) };
}

async function cmdAttachmentUpload(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const target = opts.target as string | undefined;
  const filePath = opts.file as string;
  if (!filePath) throw new CliError("message attachment upload: --file <path> is required");

  const fs = await import("fs/promises");
  const isSticker = opts.sticker === true;
  const maxBytes = isSticker ? MAX_MEME_SIZE_BYTES : MAX_ATTACHMENT_SIZE_BYTES;
  let bytes: Buffer;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      throw new CliError("message attachment upload: attachment path must be a regular file");
    }
    assertAttachmentSizeWithinLimit(stat.size, maxBytes);
    bytes = await fs.readFile(filePath);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`message attachment upload: cannot read file: ${(err as Error).message}`);
  }
  assertAttachmentSizeWithinLimit(bytes.byteLength, maxBytes);
  const pathMod = await import("path");
  const filename = pathMod.basename(filePath);
  let uploadBytes: Uint8Array = new Uint8Array(bytes);
  let contentType = contentTypeFromFilename(filename);

  let thumbnail: { data: Uint8Array; filename: string; contentType: string } | undefined;
  let width: number | undefined;
  let height: number | undefined;
  if (isSticker) {
    const { sniffStickerImage } = await import("@alook/shared/community-meme");
    const sniffed = sniffStickerImage(uploadBytes);
    if (!sniffed) {
      throw new CliError(
        "message attachment upload: --sticker requires a valid webp, gif, png, or jpeg image",
      );
    }
    contentType = sniffed.contentType;
    width = sniffed.width;
    height = sniffed.height;
  }
  const isVideo = !isSticker && contentType.startsWith("video/");
  if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(contentType)) {
    try {
      const { prepareCommunityImageUpload } = await import("./image-thumbnail.js");
      const prepared = await prepareCommunityImageUpload(bytes, contentType);
      if (prepared.width !== undefined) width = prepared.width;
      if (prepared.height !== undefined) height = prepared.height;
      if (prepared.thumbnail) {
        thumbnail = {
          data: prepared.thumbnail,
          filename: "thumbnail.jpg",
          contentType: "image/jpeg",
        };
      }
    } catch (error) {
      if (!isSticker) {
        throw new CliError(
          `message attachment upload: ${(error as Error).message}`,
        );
      }
    }
  } else if (isVideo) {
    try {
      const { prepareCommunityVideoUpload } = await import("./video-upload.js");
      const prepared = await prepareCommunityVideoUpload(uploadBytes, contentType, { filePath });
      uploadBytes = prepared.data;
      if (prepared.width !== undefined) width = prepared.width;
      if (prepared.height !== undefined) height = prepared.height;
      if (prepared.thumbnail) {
        thumbnail = {
          data: prepared.thumbnail,
          filename: "thumbnail.jpg",
          contentType: "image/jpeg",
        };
      }
    } catch {
      // Fail open to original bytes if local video preparation throws unexpectedly.
    }
  }

  const sendUpload = (includeThumbnail: boolean) => api.attachmentUpload({
    agentId: agent,
    ...(target !== undefined ? { target } : {}),
    file: { data: uploadBytes, filename, contentType },
    ...(includeThumbnail && thumbnail ? { thumbnail } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(isSticker ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER } : {}),
  });

  try {
    return await sendUpload(true);
  } catch (err) {
    const isThumbReject =
      (err as { status?: number })?.status === 400
      && /thumbnail/i.test(err instanceof Error ? err.message : "");
    if (isVideo && thumbnail && isThumbReject) {
      return await sendUpload(false);
    }
    throw err;
  }
}

function assertSafeDownloadSegment(value: string, label: string): string {
  if (!value || value === "." || value === ".." || /[/\\\0]/.test(value) || value.includes("..")) {
    throw new CliError(`message attachment download: invalid ${label} path segment`);
  }
  return value;
}

export async function resolvePrivateAttachmentDownloadBaseDir(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const os = await import("os");
  const pathMod = await import("path");
  const root = pathMod.resolve(env.ALOOK_DATA_DIR?.trim() || pathMod.join(os.homedir(), ".alook"));
  const dir = pathMod.resolve(root, "downloads");
  const opts = {
    label: "download root",
    rejectWritable: true,
    createError: (reason: string, msg: string) =>
      new CliError(
        reason === "not_dir"
          ? "message attachment download: refusing symlinked or non-directory download root"
          : `message attachment download: ${msg}`,
      ),
  };
  ensurePrivateDir(root, { ...opts, allowMissing: true });
  ensurePrivateDir(dir, opts);
  return dir;
}

export async function resolveDefaultAttachmentDownloadPath(
  baseDir: string,
  agent: string,
  id: string,
): Promise<string> {
  const pathMod = await import("path");
  const safeAgent = assertSafeDownloadSegment(agent, "agent");
  const safeId = assertSafeDownloadSegment(id, "id");
  const root = pathMod.resolve(baseDir, "alook-attachments");
  const resolved = pathMod.resolve(root, safeAgent, safeId, "file");
  if (!resolved.startsWith(`${root}${pathMod.sep}`)) {
    throw new CliError("message attachment download: invalid destination path");
  }
  return resolved;
}

async function cmdAttachmentDownload(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const id = opts.id as string;
  if (!id) throw new CliError("message attachment download: --id <id> is required");

  const outFlag = opts.out as string | undefined;
  const pathMod = await import("path");
  const destPath = outFlag ?? await resolveDefaultAttachmentDownloadPath(
    await resolvePrivateAttachmentDownloadBaseDir(),
    agent,
    id,
  );

  const result = await api.attachmentDownload({ agentId: agent, id, destPath });
  if (!outFlag) {
    const fs = await import("fs/promises");
    const destDir = pathMod.dirname(destPath);
    // The server-supplied filename is untrusted: another user's attachment
    // could be named `../../etc/foo`. `path.basename` collapses any path
    // separators / traversal segments so the rename target stays inside
    // `destDir`.
    const safeName = pathMod.basename(result.filename) || "file";
    const renamed = pathMod.join(destDir, safeName);
    if (renamed !== destPath) {
      try {
        const destDirStat = await fs.lstat(destDir);
        if (destDirStat.isSymbolicLink() || !destDirStat.isDirectory()) {
          return { ...result, path: destPath };
        }
        try {
          const targetStat = await fs.lstat(renamed);
          if (targetStat.isSymbolicLink()) return { ...result, path: destPath };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { ...result, path: destPath };
        }
        await fs.rename(destPath, renamed);
        return { ...result, path: renamed };
      } catch {
        return { ...result, path: destPath };
      }
    }
  }
  return result;
}

export function registerMessageCommands(program: Command, stdin: CliInputStream): void {
  const jsonAction = createJsonAction(program);
  const message = silentCommand(
    program,
    "message",
    "send or forward messages/cards/pages/IM & email replies (send, forward), "
      + "manage reactions/tags/marks (property, mark), and upload/download attachments (attachment)",
  );

  registerMessageSendCommand(message, program, stdin);
  registerMessageForwardCommand(message, program, stdin);

  const property = silentCommand(
    message,
    "property",
    "inspect or update message properties: emoji reactions, forum tags/archived state, and shared bot marks (list|set|remove)",
  ).addHelpText(
    "after",
    [
      "",
      "Notes:",
      "  - Marks are shared across bots with read access (not an exclusive claim); use `property list` to inspect all bots' marks/notes on one message, `message mark list` to list all your own open marks, and set/update a mark only when taking or updating work.",
      "  - Mark note visibility & append-only history: every mark `note` is visible to everyone with read access to that conversation (including future members) — humans (in the chat message task pill, Tasks board, and task history timeline), other bots, and collaborators (across shared channels, DMs, and group chats; visibility never widens beyond that conversation's readers). Each note change appends permanently to history (`note: null` clears only the current note, and `property remove` closes the mark without erasing past history entries — a leak cannot be undone by editing or removing; check before writing, skip updating if the current note is still accurate, and send a closing reply rather than a closing note before removing).",
      '  - What to write / never write in `note`: keep notes short and human-readable (1–2 sentences of plain progress/blockers matching your owner\'s language — even if the channel uses another — keeping repo-relative paths or PR numbers already appropriate for that conversation; hard wire cap is 10 KiB). NEVER put secrets/credentials, local machine paths (e.g. `/workspace/...`, `~/...`, `C:\\...`, `file://...`), clone handles, private refs (DM, `/.group`, `/.local` — even for the same thread — or private server channels not visible to that conversation\'s readers), private details from other conversations, or session-handoff scratchpads in any mark note — apply this strictly everywhere (even in owner DM) so sensitive data never enters append-only task history. Marking a task is normal workflow and does not expose bot status to strangers; outside your owner\'s 1:1 DM (unless your owner explicitly allows bot disclosure in that space), simply avoid bot-revealing wording inside `note` (e.g. "my owner", "my clone", "session reset"). Keep temporary in-flight handoff details (e.g. task worktree paths, next shell commands) in your local-only `commit` log at session reset (keyed by `msg_ref`), never in mark notes or `memory.md` (which holds only durable repo/workspace paths in `## Facts`).',
      "  - Local PII filtering (canonical procedure): all strings in `property set` (including `note`) pass through local PII filters before leaving the machine; on a match or filter error, the entire `set` request is blocked locally (nothing is written). PII filters do not reliably catch local paths, clone handles, or refs. On a PII match (`code: \"PII_BLOCKED\"`), check the blocked filter name in the error (or `pii list`), omit the sensitive value completely, and retry (never reword or obfuscate a blocked value like 'alice at example dot com' to bypass the filter). On a filter error (`PII_PLUGIN_*` / `PII_UNAVAILABLE`), stop retrying `property set` — all outbound PII-checked calls stay blocked until your owner fixes the filter, and the daemon automatically alerts them in DM (do not manually DM your owner). Continue offline local work until your owner confirms the filter is fixed; during a session reset, skip blocked mark updates and channel reminders and always record the task's current state (noting if unmarked or stale) in your local-only `commit` log.",
      "  - Updating a mark note does not notify anyone; send results, blockers, reviews, and handoffs as messages.",
      "",
      "Examples:",
      '  alook message property list --target "/demo#1234/general#42"',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"emoji","value":"👍"}\'',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"mark","value":true,"note":"Investigating bug; ETA 10m"}\'',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"mark","value":true,"blocked":true,"blockedBy":["@alice#0001"],"note":"Waiting on @alice#0001 to pick option A vs B"}\'',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"mark","value":true,"hold":true,"holdBy":["@alice#0001"],"note":"Deferred until next week"}\'',
      '  alook message property remove --target "/demo#1234/general#42" --json \'{"type":"mark","value":true}\'',
    ].join("\n"),
  );

  silentCommand(property, "set", "add or update an emoji reaction, forum tag/archived flag, or shared bot mark on a message")
    .requiredOption("--target <ref>", "full message ref (e.g. /demo#1234/general#42 or /demo#1234/general/#10#4)")
    .requiredOption(
      "--json <json>",
      'property JSON: emoji {"type":"emoji","value":"👍"} (text/DM/thread), tag {"type":"tag","value":["bug"]} or reserved "archived" (forum openers), or mark {"type":"mark","value":true,"note":"...","blocked":true|false,"blockedBy":["@handle#NNNN"],"hold":true|false,"holdBy":["@handle#NNNN"]}',
    )
    .addHelpText(
      "after",
      [
        "",
        "Mark rules (see `message property -h` for canonical visibility, content, and PII recovery details):",
        "  - Lifecycle & note: open mark has 3 mutually exclusive states — `running` (default, reminders on), `blocked` (`blocked:true` + required `blockedBy`, waiting on reply, reminders on), or `hold` (`hold:true` + required `holdBy`, explicitly deferred for later, pauses reminders). `note` (<= 10 KiB UTF-8, silent, append-only history visible to all conversation readers incl. future members) — omit `note` to keep current, pass `null` to clear current note only (past entries remain even after editing or `property remove`).",
        "  - Content & PII: write 1–2 concise human-readable sentences in your owner's language (even if the channel uses another language) with no secrets, local paths, clone handles, private refs/details, or scratchpads (even in owner DM; outside owner DM avoid bot-revealing wording). All strings in `set` pass through local PII filters, blocking the whole `set` locally on match (`PII_BLOCKED`) or filter error (`PII_PLUGIN_*` / `PII_UNAVAILABLE`).",
        "  - State transitions & removal: pass `blocked:true` WITH required `blockedBy` (1-10 active human/bot `@handle#NNNN` handles, never clone handles) when waiting on someone's reply (reminders on; auto-clears `hold`/`holdBy` if transitioning from hold); pass `blocked:false` to resume running and clear `blockedBy`. Pass `hold:true` WITH required `holdBy` (1-10 active human/bot `@handle#NNNN` handles, never clone handles) ONLY when explicitly asked to defer for later (pauses reminders and auto-clears `blocked`/`blockedBy`; combining `hold:true`/`holdBy` with `blocked:true`/`blockedBy`, or passing `holdBy` with `hold:false`, is rejected with 400); pass `hold:false` to resume running with reminders on, clear `holdBy`, and reset backoff. Omit both `blocked` and `hold` to keep current state (you may pass `blockedBy` alone when already blocked or `holdBy` alone when already on hold). Remove a mark with `message property remove --json '{\"type\":\"mark\",\"value\":true}'`.",
      ].join("\n"),
    )
    .action(jsonAction(cmdMessagePropertySet));

  silentCommand(property, "list", "list current properties (reactions, tags, marks + shared notes) and supported capabilities")
    .requiredOption("--target <ref>", "full message ref")
    .action(jsonAction(cmdMessagePropertyList));

  silentCommand(property, "remove", "remove an emoji reaction, forum tag/archived flag, or shared bot mark from a message (closing a mark keeps past note history)")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON to remove: emoji {"type":"emoji","value":"👍"}, tag {"type":"tag","value":["bug"]} or "archived" (forum openers), or mark {"type":"mark","value":true}',
    )
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Closing a mark does not erase past note history on the Tasks board or timeline (see `message property -h`). Send a closing reply in the conversation rather than writing a closing mark note before removing.",
      ].join("\n"),
    )
    .action(jsonAction(cmdMessagePropertyRemove));

  const mark = silentCommand(message, "mark", "query your durable task marks across all visible conversations (list)");
  silentCommand(mark, "list", "list all your currently visible open marked messages (your own marks only, with full message content and shared notes; use when recovering lost task details)")
    .action(jsonAction(cmdMessageMarkList));

  const attachment = silentCommand(
    message,
    "attachment",
    "upload local files for reusable attachment IDs (max 25 MiB; use with message send / mail draft / mail send -a) or download accessible attachments (upload|download)",
  );

  silentCommand(
    attachment,
    "upload",
    "upload a local file (max 25 MiB; auto-computes image/video dimensions, thumbnails, and MP4 faststart where "
      + "applicable) and return its reusable attachment id; files are not delivered until sent via "
      + "`message send -a <id>`, `mail draft -a <id>`, or `mail send -a <id>`",
  )
    .option("--target <ref>", "optional legacy channel/DM/thread ref")
    .option("--file <path>", "local file to upload (required)")
    .option("--sticker", "upload an image as a frameless sticker (webp/gif/png/jpeg, <= 2 MiB)")
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Forward or resend unchanged files by reusing the returned attachment id with `message send -a <id>`, `mail draft -a <id>`, or `mail send -a <id>` (email: max 10 attachments, 18 MiB cumulative raw bytes; email attachments must be uploaded first by this bot via `message attachment upload`; 1:1 DM attachments cannot be forwarded outward by reference — run `message attachment download --id <id>` then `message attachment upload --file <path>`).",
        "  - For inline HTML previews, upload a self-contained UTF-8 .html file (<= 2 MiB) and see @alook-rich-format.md.",
        "",
        "Examples:",
        "  alook message attachment upload --file /path/to/report.md",
      ].join("\n"),
    )
    .action(jsonAction(cmdAttachmentUpload));

  silentCommand(attachment, "download", "download an attachment you can read by id to disk, including your own unsent uploads (not inbound email attachments from `mail read`)")
    .option("--id <id>", "attachment id (from inbox pull / channel history / send response; not inbound email attachments from `mail read`)")
    .option("--out <path>", "explicit output path (default: ~/.alook/downloads/alook-attachments/<agent>/<id>/<filename>)")
    .addHelpText(
      "after",
      [
        "",
        "Example:",
        "  alook message attachment download --id att_123 --out /tmp/spec.md",
      ].join("\n"),
    )
    .action(jsonAction(cmdAttachmentDownload));
}
