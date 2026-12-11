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
  if (bytes.byteLength > CLIENT_MAX_ATTACHMENT_BYTES) {
    throw new CliError(
      `message attachment upload: file too large — ${bytes.byteLength} bytes, max ${CLIENT_MAX_ATTACHMENT_BYTES}`,
    );
  }
  const pathMod = await import("path");
  const filename = pathMod.basename(filePath);
  const contentType = contentTypeFromFilename(filename);

  let thumbnail: { data: Uint8Array; filename: string; contentType: string } | undefined;
  let width: number | undefined;
  let height: number | undefined;
  if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(contentType)) {
    try {
      const { prepareCommunityImageUpload } = await import("./image-thumbnail.js");
      const prepared = await prepareCommunityImageUpload(bytes, contentType);
      width = prepared.width;
      height = prepared.height;
      if (prepared.thumbnail) {
        thumbnail = {
          data: prepared.thumbnail,
          filename: "thumbnail.jpg",
          contentType: "image/jpeg",
        };
      }
    } catch (error) {
      throw new CliError(
        `message attachment upload: ${(error as Error).message}`,
      );
    }
  }

  const result = await api.attachmentUpload({
    agentId: agent,
    ...(target !== undefined ? { target } : {}),
    file: { data: new Uint8Array(bytes), filename, contentType },
    ...(thumbnail ? { thumbnail } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  });
  return result;
}

async function cmdAttachmentDownload(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const id = opts.id as string;
  if (!id) throw new CliError("message attachment download: --id <id> is required");

  const outFlag = opts.out as string | undefined;
  const os = await import("os");
  const pathMod = await import("path");
  const destPath = outFlag ?? pathMod.join(os.tmpdir(), "alook-attachments", agent, id, "file");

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
  const message = silentCommand(program, "message", "message operations");

  registerMessageSendCommand(message, program, stdin);

  const property = silentCommand(message, "property", "message property operations");

  silentCommand(property, "set", "add a supported property value to a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON: emoji {"type":"emoji","value":"👍"} (text/DM/thread), tag {"type":"tag","value":["bug"]} or reserved "archived" (forum openers), mark {"type":"mark","value":true,"note":"...","follow":true|false} (shared across bots; follow defaults to true on create, pass false to pause reminders while keeping a long-term mark, pass true to resume reminders and reset backoff, omit to keep current follow state; note <= 10 KiB UTF-8, omit to keep, null to clear)',
    )
    .action(jsonAction(cmdMessagePropertySet));

  silentCommand(property, "list", "list current properties and supported capabilities")
    .requiredOption("--target <ref>", "full message ref")
    .action(jsonAction(cmdMessagePropertyList));

  silentCommand(property, "remove", "remove a supported property value from a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON to remove: emoji {"type":"emoji","value":"👍"}, tag {"type":"tag","value":["bug"]} or "archived" (forum openers), or mark {"type":"mark","value":true}',
    )
    .action(jsonAction(cmdMessagePropertyRemove));

  const mark = silentCommand(message, "mark", "global durable-mark queries");
  silentCommand(mark, "list", "list all currently visible marked messages").action(jsonAction(cmdMessageMarkList));

  const attachment = silentCommand(message, "attachment", "attachment operations");

  silentCommand(attachment, "upload", "upload a local file and get its reusable attachment id")
    .option("--target <ref>", "optional legacy target (channel, DM, or thread ref)")
    .option("--file <path>", "local file to upload")
    .action(jsonAction(cmdAttachmentUpload));

  silentCommand(attachment, "download", "download an attachment you can read by id to disk, including your own unsent uploads")
    .option("--id <id>", "attachment id (from inbox pull / send response)")
    .option("--out <path>", "explicit output path (default: /tmp/alook-attachments/<agent>/<id>/<filename>)")
    .action(jsonAction(cmdAttachmentDownload));
}
