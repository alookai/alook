import type { Command } from "commander";
import { randomUUID } from "node:crypto";
import type { ForwardRequest } from "@alook/shared";
import { dispatchCommunitySend } from "./cli-message-send.js";
import { silentCommand } from "./command-helpers.js";
import {
  CliError,
  type CliInputStream,
  agentId,
  createJsonAction,
  getApi,
  parseAckBeaconOption,
  readLiteralInput,
  stripMalformedAlookHeredocTail,
} from "./cli-runtime.js";

const CLIENT_MAX_STDIN_READ_BYTES = 64 * 1024;

function collectMessageRefs(rawFlag: unknown): string[] {
  const entries = Array.isArray(rawFlag) ? rawFlag : [];
  const refs: string[] = [];
  for (const item of entries) {
    for (const part of String(item).split(/,\s*(?=\/)/)) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith(",") || trimmed.endsWith(",")) {
        throw new CliError(
          "message forward: --message <msg_ref> must not contain empty refs",
          'Pass one or more msg_refs from the same channel, e.g. -m "/demo#1234/general#42".',
        );
      }
      refs.push(trimmed);
    }
  }
  return refs;
}

async function cmdMessageForward(
  opts: Record<string, unknown>,
  stdin: CliInputStream,
): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const rawTarget = String(opts.target);
  const messageRefs = collectMessageRefs(opts.message);
  if (messageRefs.length === 0) {
    throw new CliError(
      "message forward: at least one -m, --message <msg_ref> is required",
      'Example: alook message forward --target "/demo#1234/digest" -m "/demo#1234/general#42"',
    );
  }

  const {
    BOT_FORWARD_COMMENT_MAX_BYTES,
    parseForwardMessageRefs,
    parseForwardTargetRef,
  } = await import("@alook/shared");

  const parsedTarget = parseForwardTargetRef(rawTarget);
  if (!parsedTarget.ok) {
    throw new CliError(`message forward: ${parsedTarget.error}`, parsedTarget.hint);
  }
  const parsedRefs = parseForwardMessageRefs(messageRefs);
  if (!parsedRefs.ok) {
    throw new CliError(`message forward: ${parsedRefs.error}`);
  }

  const ack = parseAckBeaconOption(opts.ack, "message forward");
  const stdinSelected = opts.stdin === true;
  const filePath = typeof opts.file === "string" && opts.file.trim() ? opts.file : undefined;
  if (opts.file !== undefined && !filePath) {
    throw new CliError("message forward: --file <path> must be a non-empty file path");
  }
  let comment: string | undefined;
  if (stdinSelected || filePath !== undefined) {
    const literalText = await readLiteralInput({
      command: "message forward",
      stdinSelected,
      stdin,
      filePath,
      fileOption: "--file",
      maxBytes: CLIENT_MAX_STDIN_READ_BYTES,
    });
    const text = stripMalformedAlookHeredocTail(literalText ?? "");
    const textBytes = Buffer.byteLength(text, "utf8");
    const sourceLabel = filePath !== undefined ? "--file" : "--stdin";
    if (textBytes > BOT_FORWARD_COMMENT_MAX_BYTES) {
      throw new CliError(
        `message forward: ${sourceLabel} comment is ${textBytes} bytes; `
          + `max ${BOT_FORWARD_COMMENT_MAX_BYTES} UTF-8 bytes.`,
      );
    }
    if (text.trim().length > 0) comment = text;
  }

  if (!api.forward) {
    throw new CliError("message forward: forwarding is unavailable in this environment");
  }
  const req: ForwardRequest = {
    agentId: agent,
    target: parsedTarget.targetRef,
    messageRefs,
    ...(comment !== undefined ? { comment } : {}),
    nonce: randomUUID(),
    ...(ack ? { ack } : {}),
  };
  return dispatchCommunitySend(parsedTarget.targetRef, req.ack, () => api.forward!(req));
}

export function registerMessageForwardCommand(
  message: Command,
  program: Command,
  stdin: CliInputStream,
): void {
  const jsonAction = createJsonAction(program);

  silentCommand(
    message,
    "forward",
    "forward 1-10 messages from a source channel to any accessible target channel, "
      + "thread, group, or DM (cross-channel/cross-server supported; optional --stdin comment <= 1 KiB)",
  )
    .requiredOption(
      "--target <ref>",
      "destination conversation ref without trailing #N "
        + "(e.g. /demo#1234/digest, /demo#1234/digest/#10, /.dm/alice#0001, or /.group/<id>)",
    )
    .option(
      "-m, --message <msg_ref>",
      "source msg_ref with #seq (repeatable or comma-separated; "
        + "all refs must be in the same source channel, max 10)",
      (v, prev: string[] = []) => [...prev, v],
      [] as string[],
    )
    .option(
      "--stdin",
      "optional UTF-8 comment read from non-TTY stdin (max 1 KiB; mutually exclusive with --file); "
        + "omit to forward without a comment",
    )
    .option(
      "--file <path>",
      "optional UTF-8 comment read from a local file (max 1 KiB; mutually exclusive with --stdin)",
    )
    .option(
      "--ack <id>",
      "acknowledge an inline delivery beacon (e.g. a7f2) in the same request "
        + "(acknowledges the delivered batch)",
    )
    .addHelpText(
      "after",
      [
        "",
        "Rules:",
        "  - All `-m` msg_refs in one call must belong to the same source conversation "
          + "(max 10; `/.local/*` is forbidden); `--target` can be any accessible "
          + "channel, thread, group, or DM (including another server).",
        "  - 1:1 DM messages, 1:1 DM attachments, and 1:1 DM Pages cannot be "
          + "forwarded outward to another conversation.",
        "  - Local PII filters scan any `--stdin` comment plus the forwarded "
          + "messages' content, attachments, and Pages before sending.",
        "",
        "Examples:",
        '  alook message forward --target "/other#5678/digest" '
          + '-m "/demo#1234/general#42" -m "/demo#1234/general#43"',
        '  alook message forward --target "/demo#1234/digest" '
          + '-m "/demo#1234/general#42,/demo#1234/general#43" --ack a7f2 --stdin <<\'EOF\'',
        "  Sharing the release notes from #general.",
        "  EOF",
      ].join("\n"),
    )
    .action(jsonAction((opts) => cmdMessageForward(opts, stdin)));
}
