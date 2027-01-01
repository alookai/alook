import { MEDIA_EXTENSION_CONTENT_TYPES } from "@alook/shared/constants/community";
import type { Command } from "commander";
import type { ServerApi } from "../server/contract.js";
import { normalizeAckBeaconId } from "../credentials/inbox-ack-beacon-store.js";
import { proxyServerApiFromEnv } from "./proxy-server-api.js";

/** The mandatory output envelope. Null/undefined fields are stripped on print. */
export interface Envelope {
  success?: unknown;
  error?: string;
  hint?: string;
  /** Stable machine code carried up from an upstream error body (e.g.
   *  `already_friends`, `blocked`). Present only on the error envelope. */
  code?: string;
  platformDetails?: Record<string, unknown>;
}

/** A command failure with a human-readable message destined for `error`. */
export class CliError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}

export function printEnvelope(env: Envelope): void {
  const out: Record<string, unknown> = {};
  if (env.success !== undefined && env.success !== null) out.success = env.success;
  if (env.error !== undefined && env.error !== null) out.error = env.error;
  if (env.code !== undefined && env.code !== null) out.code = env.code;
  if (env.hint !== undefined && env.hint !== null) out.hint = env.hint;
  if (env.platformDetails) Object.assign(out, env.platformDetails);
  process.stdout.write(JSON.stringify(out) + "\n");
}

let injectedApi: ServerApi | null = null;
export function setApiForTesting(api: ServerApi | null): void {
  injectedApi = api;
}

export function getApi(): ServerApi {
  if (injectedApi) return injectedApi;
  const fromEnv = proxyServerApiFromEnv();
  if (fromEnv) return fromEnv;
  throw new CliError("no ServerApi available — ALOOK_PROXY_CONFIG or ALOOK_PROXY_URL + ALOOK_PROXY_TOKEN_FILE must be set");
}

export function agentId(opts: Record<string, unknown>): string {
  const id = (opts.agent as string) || process.env.ALOOK_AGENT_ID || process.env.ALOOK_ID;
  if (!id) throw new CliError("agent identity required — pass --agent <id> or set ALOOK_AGENT_ID");
  return id;
}

const TEXT_ESCAPE_MAP: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\" };

/**
 * Decode the standard backslash escapes an agent types into `--text`
 * (`\n`→newline, `\t`→tab, `\r`→CR, `\\`→one backslash). Single left-to-right
 * pass via one regex so `\\` is consumed as a unit BEFORE its following char —
 * sequential `.replace` calls would turn `\\n` (an escaped backslash + n) into
 * a newline, which is wrong. Unknown escapes (`\q`) and a trailing lone `\`
 * pass through unchanged (backslash kept) — conservative, never drops data.
 * Only applied to `--text`; `--file` content stays byte-literal.
 */
export function decodeTextEscapes(s: string): string {
  return s.replace(/\\(.)/g, (m, c: string) => TEXT_ESCAPE_MAP[c] ?? m);
}

export interface CliInputStream extends AsyncIterable<string | Uint8Array> {
  isTTY?: boolean;
}

export interface CliIo {
  stdin?: CliInputStream;
}

function decodeLiteralUtf8(
  raw: Buffer,
  args: { command: string; sourceLabel: string; strictUtf8?: boolean; utf8ErrorLabel?: string },
): string {
  if (args.strictUtf8) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      const label = args.utf8ErrorLabel ?? "valid UTF-8";
      throw new CliError(`${args.command}: ${args.sourceLabel} must be ${label}`);
    }
  }
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  return (hasBom ? raw.subarray(3) : raw).toString("utf8");
}

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minStart = Math.max(0, buf.length - 4);
  while (i > minStart && (buf[i]! & 0xc0) === 0x80) i -= 1;
  const lead = buf[i]!;
  if ((lead & 0x80) === 0) return buf;
  if ((lead & 0xc0) === 0x80) return buf.subarray(0, i);
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return buf.length - i < expected ? buf.subarray(0, i) : buf;
}

function decodeUtf8PrefixSafe(raw: Buffer): string {
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  return trimIncompleteUtf8Tail(hasBom ? raw.subarray(3) : raw).toString("utf8");
}

/**
 * Read a free-form UTF-8 value without putting it in argv. `--stdin` is always
 * explicit so an omitted body can never hang waiting for an interactive
 * terminal. Both sources strip at most one leading UTF-8 BOM (PowerShell 5.1
 * `Set-Content -Encoding UTF8` prepends a BOM) and stay byte-literal otherwise
 * (CRLF and whitespace are preserved).
 */
export async function readLiteralInput(args: {
  command: string;
  stdinSelected: boolean;
  stdin?: CliInputStream;
  filePath?: string;
  fileOption?: string;
  maxBytes?: number;
  strictUtf8?: boolean;
  utf8ErrorLabel?: string;
  onStdinTruncated?: (capturedPrefix: string) => void;
}): Promise<string | undefined> {
  const { command, stdinSelected, stdin, filePath } = args;
  const fileOption = args.fileOption ?? "--file";
  if (stdinSelected && filePath !== undefined) {
    throw new CliError(`${command}: --stdin and ${fileOption} are mutually exclusive`);
  }

  if (stdinSelected) {
    if (!stdin) throw new CliError(`${command}: stdin is unavailable`);
    if (stdin.isTTY === true) {
      const suffix = args.fileOption ? `; use ${args.fileOption} in an interactive terminal` : "";
      throw new CliError(`${command}: --stdin requires piped input${suffix}`);
    }
    try {
      const chunks: Buffer[] = [];
      let byteCount = 0;
      for await (const chunk of stdin) {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
        const prevCount = byteCount;
        byteCount += bytes.byteLength;
        if (args.maxBytes !== undefined && byteCount > args.maxBytes) {
          if (args.onStdinTruncated) {
            const remaining = args.maxBytes - prevCount;
            if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
            args.onStdinTruncated(decodeUtf8PrefixSafe(Buffer.concat(chunks)));
          }
          throw new CliError(`${command}: input exceeds ${args.maxBytes} UTF-8 bytes`);
        }
        chunks.push(bytes);
      }
      const raw = Buffer.concat(chunks);
      return decodeLiteralUtf8(raw, {
        command,
        sourceLabel: "--stdin",
        strictUtf8: args.strictUtf8,
        utf8ErrorLabel: args.utf8ErrorLabel,
      });
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`${command}: cannot read stdin: ${(err as Error).message}`);
    }
  }

  if (filePath !== undefined) {
    const fs = await import("fs/promises");
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) {
        throw new CliError(`${command}: ${fileOption} must be a regular file`);
      }
      if (args.maxBytes !== undefined && stat.size > args.maxBytes) {
        throw new CliError(`${command}: input exceeds ${args.maxBytes} UTF-8 bytes`);
      }
      const raw = await fs.readFile(filePath);
      if (args.maxBytes !== undefined && raw.byteLength > args.maxBytes) {
        throw new CliError(`${command}: input exceeds ${args.maxBytes} UTF-8 bytes`);
      }
      return decodeLiteralUtf8(raw, {
        command,
        sourceLabel: fileOption,
        strictUtf8: args.strictUtf8,
        utf8ErrorLabel: args.utf8ErrorLabel,
      });
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`${command}: cannot read file: ${(err as Error).message}`);
    }
  }

  return undefined;
}

const MALFORMED_ALOOK_HEREDOC_TAIL =
  /(^|\r?\n)(?:["']ALOOK_MESSAGE_[A-Z0-9_]+["']?|ALOOK_MESSAGE_[A-Z0-9_]+["'])(?:\r?\n)?$/;

export function stripMalformedAlookHeredocTail(input: string): string {
  return input.replace(MALFORMED_ALOOK_HEREDOC_TAIL, "$1");
}

export function contentTypeFromFilename(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = filename.slice(dot + 1).toLowerCase();
  if (Object.hasOwn(MEDIA_EXTENSION_CONTENT_TYPES, ext)) {
    return MEDIA_EXTENSION_CONTENT_TYPES[ext];
  }
  switch (ext) {
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "pdf": return "application/pdf";
    case "html": case "htm": return "text/html";
    case "jsx": return "text/jsx";
    case "txt": case "md": case "log": case "ui": case "genui": return "text/plain";
    case "json": return "application/json";
    case "zip": return "application/zip";
    default: return "application/octet-stream";
  }
}

export function parseAckBeaconOption(raw: unknown, commandName: string): string | undefined {
  if (raw === undefined) return undefined;
  const normalized = normalizeAckBeaconId(String(raw).trim());
  if (!normalized) {
    throw new CliError(`${commandName}: --ack <id> must be a short alphanumeric delivery beacon id (e.g. a7f2)`);
  }
  return normalized;
}

export function resolveTargetArg(
  positional: string | undefined,
  flagValue: string | undefined,
  flagName: string,
  commandName: string,
): string {
  const pos = positional?.trim() || "";
  const opt = flagValue?.trim() || "";
  if (pos && opt && pos !== opt) {
    throw new CliError(`${commandName}: conflicting positional argument and ${flagName}`);
  }
  const resolved = opt || pos;
  if (!resolved) {
    throw new CliError(`${commandName}: ${flagName} is required`);
  }
  return resolved;
}

export function createJsonAction(program: Command) {
  return (handler: (opts: Record<string, unknown>) => Promise<unknown>) =>
    async function (this: Command) {
      printEnvelope({ success: await handler({ ...program.opts(), ...this.opts() }) });
    };
}
