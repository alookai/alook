import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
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
import { registerMessageSendCommand } from "./cli-message-send.js";
import { ensurePrivateDir } from "./private-json-file.js";

const CLIENT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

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
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(filePath);
  } catch (err) {
    throw new CliError(`message attachment upload: cannot read file: ${(err as Error).message}`);
  }
  const isSticker = opts.sticker === true;
  const maxBytes = isSticker ? MAX_MEME_SIZE_BYTES : CLIENT_MAX_ATTACHMENT_BYTES;
  if (bytes.byteLength > maxBytes) {
    throw new CliError(
      `message attachment upload: file too large — ${bytes.byteLength} bytes, max ${maxBytes}`,
    );
  }
  const pathMod = await import("path");
  const filename = pathMod.basename(filePath);
  const rawBytes = new Uint8Array(bytes);
  let contentType = contentTypeFromFilename(filename);

  let thumbnail: { data: Uint8Array; filename: string; contentType: string } | undefined;
  let width: number | undefined;
  let height: number | undefined;
  if (isSticker) {
    const { sniffStickerImage } = await import("@alook/shared/community-meme");
    const sniffed = sniffStickerImage(rawBytes);
    if (!sniffed) {
      throw new CliError(
        "message attachment upload: --sticker requires a valid webp, gif, png, or jpeg image",
      );
    }
    contentType = sniffed.contentType;
    width = sniffed.width;
    height = sniffed.height;
  }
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
  }

  const result = await api.attachmentUpload({
    agentId: agent,
    ...(target !== undefined ? { target } : {}),
    file: { data: rawBytes, filename, contentType },
    ...(thumbnail ? { thumbnail } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(isSticker ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER } : {}),
  });
  return result;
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
    "send messages/cards/pages/IM & email replies (send), manage reactions/tags/marks (property, mark), and upload/download attachments (attachment)",
  );

  registerMessageSendCommand(message, program, stdin);

  const property = silentCommand(
    message,
    "property",
    "inspect or update message properties: emoji reactions, forum tags/archived state, and shared bot marks (list|set|remove)",
  ).addHelpText(
    "after",
    [
      "",
      "Notes:",
      "  - Marks are shared across bots with read access (not an exclusive claim); use `property list` to inspect another bot's progress and set/update a mark only when taking or updating work.",
      "  - Updating a mark note does not notify anyone; send results, blockers, reviews, and handoffs as messages.",
      "",
      "Examples:",
      '  alook message property list --target "/demo#1234/general#42"',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"emoji","value":"👍"}\'',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"mark","value":true,"note":"Investigating bug; ETA 10m"}\'',
      '  alook message property set --target "/demo#1234/general#42" --json \'{"type":"mark","value":true,"blocked":true,"blockedBy":["@gus#1813"],"note":"Waiting on owner decision (A vs B)"}\'',
      '  alook message property remove --target "/demo#1234/general#42" --json \'{"type":"mark","value":true}\'',
    ].join("\n"),
  );

  silentCommand(property, "set", "add or update an emoji reaction, forum tag/archived flag, or shared bot mark on a message")
    .requiredOption("--target <ref>", "full message ref (e.g. /demo#1234/general#42 or /demo#1234/general/#10#4)")
    .requiredOption(
      "--json <json>",
      'property JSON: emoji {"type":"emoji","value":"👍"} (text/DM/thread), tag {"type":"tag","value":["bug"]} or reserved "archived" (forum openers), mark {"type":"mark","value":true,"note":"...","blocked":true|false,"blockedBy":["@handle#NNNN"]} (shared across bots; open mark = running by default; note <= 10 KiB UTF-8 is visible on the task board, never notifies, each change appends a progress entry, omit to keep, null to clear; pass blocked:true WITH required blockedBy (1-10 active @handle#NNNN handles) when waiting on input/blockers to pause reminders, and blocked:false to resume reminders, clear blockedBy, and reset backoff, omit to keep current state; remove mark with `message property remove --json \'{"type":"mark","value":true}\'`)',
    )
    .action(jsonAction(cmdMessagePropertySet));

  silentCommand(property, "list", "list current properties (reactions, tags, marks + shared notes) and supported capabilities")
    .requiredOption("--target <ref>", "full message ref")
    .action(jsonAction(cmdMessagePropertyList));

  silentCommand(property, "remove", "remove an emoji reaction, forum tag/archived flag, or shared bot mark from a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON to remove: emoji {"type":"emoji","value":"👍"}, tag {"type":"tag","value":["bug"]} or "archived" (forum openers), or mark {"type":"mark","value":true}',
    )
    .action(jsonAction(cmdMessagePropertyRemove));

  const mark = silentCommand(message, "mark", "query your durable task marks across all visible conversations (list)");
  silentCommand(mark, "list", "list all currently visible marked messages with full content and shared notes (use when recovering lost task details)")
    .action(jsonAction(cmdMessageMarkList));

  const attachment = silentCommand(
    message,
    "attachment",
    "upload local files for reusable attachment IDs (max 25 MiB; use with message send / mail draft / mail send -a) or download accessible attachments (upload|download)",
  );

  silentCommand(
    attachment,
    "upload",
    "upload a local file (max 25 MiB; auto-computes image dimensions/thumbnails) and return its reusable attachment id; files are not delivered until sent via `message send -a <id>`, `mail draft -a <id>`, or `mail send -a <id>`",
  )
    .option("--target <ref>", "target ref: required as /.local/<machineId> when sharing a file with a remote machine's clone group; optional legacy channel/DM/thread ref")
    .option("--file <path>", "local file to upload (required)")
    .option("--sticker", "upload an image as a frameless sticker (webp/gif/png/jpeg, <= 2 MiB)")
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Forward or resend unchanged files by reusing the returned attachment id with `message send -a <id>`, `mail draft -a <id>`, or `mail send -a <id>` (email: max 10 attachments, 18 MiB cumulative raw bytes; email attachments must be uploaded first by this bot via `message attachment upload`; 1:1 DM attachments cannot be forwarded outward by reference — run `message attachment download --id <id>` then `message attachment upload --file <path>`).",
        "  - To share a file with a remote machine's clone group, pass `--target /.local/<machineId>` so the remote machine is authorized to download it.",
        "  - For inline HTML previews, upload a self-contained UTF-8 .html file (<= 2 MiB) and see @alook-rich-format.md.",
        "",
        "Examples:",
        "  alook message attachment upload --file /path/to/report.md",
        "  alook message attachment upload --target /.local/cm_gpu1 --file /path/to/config.json",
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
