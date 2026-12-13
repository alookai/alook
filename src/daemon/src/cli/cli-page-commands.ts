import type { Command } from "commander";
import type { ServerApi } from "../server/contract.js";
import type {
  LocalPagePreviewOptions,
  LocalPagePreviewResult,
} from "./page-local-preview.js";
import { withTransientMutationRetry } from "./transient-mutation-retry.js";
import { silentCommand } from "./command-helpers.js";
import {
  CliError,
  type CliInputStream,
  agentId,
  getApi,
  printEnvelope,
  readLiteralInput,
} from "./cli-runtime.js";

export type LocalPageCoverCapturer = (directory: string, options?: LocalPagePreviewOptions) => Promise<LocalPagePreviewResult>;

let localPageCoverCapturerOverride: LocalPageCoverCapturer | null = null;

export function setLocalPageCoverCapturerForTesting(fn: LocalPageCoverCapturer | null): void {
  localPageCoverCapturerOverride = fn;
}

async function uploadDocFile(api: ServerApi, agent: string, filePath: string, options: { title?: string } = {}) {
  const { readFile } = await import("node:fs/promises");
  const { basename } = await import("node:path");
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const bytes = new Uint8Array(await readFile(filePath));
  if (bytes.byteLength === 0) {
    throw new CliError("page upload: Markdown file is empty");
  }
  if (bytes.byteLength > ALOOK_DOC_MAX_BYTES) {
    throw new CliError("page upload: Markdown file exceeds 512 KiB limit");
  }
  const filename = basename(filePath).toLowerCase().endsWith(".md") ? basename(filePath) : `${basename(filePath)}.md`;
  const uploaded = await api.attachmentUpload({
    agentId: agent,
    file: { data: bytes, filename, contentType: "text/markdown" },
  });
  const title = options.title?.trim() || undefined;
  return withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    type: "docs",
    ...(title ? { title } : {}),
  }));
}

async function readMarkdownInput(opts: { file?: string; stdin?: boolean }, stdin: CliInputStream, commandName: string): Promise<string> {
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const filePath = typeof opts.file === "string" && opts.file.trim().length > 0 ? opts.file : undefined;
  const stdinSelected = Boolean(opts.stdin);
  if (Boolean(filePath) === stdinSelected) {
    throw new CliError(`${commandName}: pass exactly one of --file <path.md> or --stdin`);
  }
  const value = await readLiteralInput({
    command: commandName,
    stdinSelected,
    stdin,
    filePath,
    fileOption: "--file",
    maxBytes: ALOOK_DOC_MAX_BYTES,
  });
  return value ?? "";
}

async function uploadPageDirectory(api: ServerApi, agent: string, directory: string, options: { coverFile?: string; title?: string } = {}) {
  const { preparePageDirectory } = await import("./page-directory.js");
  const prepared = await preparePageDirectory(directory);
  const cover = options.coverFile !== undefined
    ? await (await import("./page-cover.js")).preparePageCover(options.coverFile)
    : await (localPageCoverCapturerOverride ?? (await import("./page-local-preview.js")).captureLocalPagePreview)(directory);
  const uploaded = await api.attachmentUpload({ agentId: agent, file: { data: prepared.bytes, filename: "page.zip", contentType: "application/zip" } });
  const title = options.title?.trim() || undefined;
  const page = await withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    ...(title ? { title } : {}),
  }));
  try {
    await withTransientMutationRetry(() => api.pageCover({ id: page.id, data: cover.data, contentType: cover.contentType }));
  } catch (error) {
    const rolledBack = await api.pageDelete({ id: page.id }).then(() => true, () => false);
    if (rolledBack) {
      throw new CliError(`page upload: cover upload failed (${(error as Error).message}); rolled back Page creation. Retry page upload.`);
    }
    throw new CliError(`Page ${page.id} was created; cover upload failed: ${(error as Error).message}. Delete it with page delete --id ${page.id} and re-upload.`);
  }
  return page;
}

export function registerPageCommands(program: Command, stdin: CliInputStream): void {
  const pageCommand = silentCommand(
    program,
    "page",
    "preview, upload, read, write, list, or delete Alook Pages and Markdown Docs (preview|upload|read|write|list|delete)",
  ).addHelpText(
    "after",
    [
      "",
      "Workflows (see @alook-rich-format.md):",
      "  - Markdown Doc: `page upload --file <doc.md>` -> `message send --target <ref> --page <id> --stdin`; edit via `page read --id <id>` then `page write --id <id> --if-match <etag>`.",
      "  - Static HTML Page: `page preview --dir <dir> --out preview.png` -> inspect screenshot -> `page upload --dir <dir> --cover preview.png` -> `message send --target <ref> --page <id> --stdin`.",
    ].join("\n"),
  );

  silentCommand(pageCommand, "preview", "render a local static HTML Page directory (requiring root index.html) at 16:10, save a screenshot to --out, and automatically shut down the temporary browser and local server")
    .requiredOption("--dir <directory>", "local static HTML directory containing index.html")
    .option("--out <path>", "required destination image path for the rendered 16:10 screenshot")
    .action(async function (this: Command) {
      const outPath = this.opts().out;
      if (!outPath) throw new CliError("page preview: --out <path> is required");
      const { writeLocalPagePreviewFile } = await import("./page-local-preview.js");
      printEnvelope({ success: await writeLocalPagePreviewFile(String(this.opts().dir), String(outPath)) });
    });

  silentCommand(pageCommand, "upload", "upload either a local static HTML directory (--dir; requires root index.html; limits: 16 MiB compressed, 32 MiB unpacked, 2,000 files; auto-captures 16:10 cover or uses --cover) or a plain UTF-8 Markdown Doc (--file <doc.md>, max 512 KiB, no cover needed), and return its reusable Page id")
    .option("--dir <directory>", "directory containing root index.html and static assets")
    .option("--file <path>", "UTF-8 Markdown file (.md, max 512 KiB) to create an Alook Doc")
    .option("--title <title>", "optional display title (defaults to Markdown H1 / filename, or index.html <title>)")
    .option("--cover <image>", "optional 16:10 cover image override for --dir HTML Pages (PNG, JPEG or WebP, max 2 MiB)")
    .action(async function (this: Command) {
      const opts = this.opts();
      const dir = opts.dir ? String(opts.dir) : undefined;
      const file = opts.file ? String(opts.file) : undefined;
      if (Boolean(dir) === Boolean(file)) {
        throw new CliError("page upload: pass exactly one of --dir <directory> or --file <doc.md>");
      }
      if (file) {
        if (opts.cover) throw new CliError("page upload: --cover is only supported for --dir HTML Pages");
        printEnvelope({
          success: await uploadDocFile(getApi(), agentId(program.opts()), file, {
            title: opts.title as string | undefined,
          }),
        });
        return;
      }
      printEnvelope({
        success: await uploadPageDirectory(getApi(), agentId(program.opts()), dir!, {
          coverFile: opts.cover as string | undefined,
          title: opts.title as string | undefined,
        }),
      });
    });

  silentCommand(pageCommand, "read", "read a Markdown Doc's current content and ETag by Page id")
    .option("--id <id>", "required Doc Page id")
    .action(async function (this: Command) {
      const id = this.opts().id;
      if (!id) throw new CliError("page read: --id is required");
      const api = getApi();
      if (!api.pageDocRead) throw new CliError("page read: not supported by current API client");
      printEnvelope({ success: await api.pageDocRead({ id: String(id) }) });
    });

  silentCommand(pageCommand, "write", "update a Markdown Doc with ETag optimistic locking (--if-match)")
    .option("--id <id>", "required Doc Page id")
    .option("--if-match <etag>", "required current ETag from page read (prevents overwriting concurrent edits)")
    .option("--file <path>", "UTF-8 Markdown file to write (mutually exclusive with --stdin)")
    .option("--stdin", "read UTF-8 Markdown content from non-TTY stdin (mutually exclusive with --file)")
    .option("--title <title>", "optional updated display title")
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = opts.id ? String(opts.id) : "";
      const ifMatch = opts.ifMatch ? String(opts.ifMatch).trim() : "";
      if (!id) throw new CliError("page write: --id is required");
      if (!ifMatch) throw new CliError("page write: --if-match <etag> is required");
      const api = getApi();
      if (!api.pageDocWrite) throw new CliError("page write: not supported by current API client");
      const markdown = await readMarkdownInput(
        { file: opts.file as string | undefined, stdin: Boolean(opts.stdin) },
        stdin,
        "page write",
      );
      const title = opts.title ? String(opts.title).trim() : undefined;
      printEnvelope({
        success: await api.pageDocWrite({
          id,
          markdown,
          ifMatch,
          ...(title ? { title } : {}),
        }),
      });
    });

  silentCommand(pageCommand, "list", "list static HTML Pages owned by this household, including unused uploads; return the total and message counts")
    .option("--limit <n>", "page size, 1..100 (default 50)").option("--cursor <cursor>", "nextCursor from the previous result")
    .action(async function (this: Command) {
      const opts = this.opts();
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new CliError("page list: --limit must be an integer from 1 to 100");
      printEnvelope({ success: await getApi().pageList({ ...(limit === undefined ? {} : { limit }), ...(opts.cursor ? { cursor: String(opts.cursor) } : {}) }) });
    });

  silentCommand(pageCommand, "delete", "permanently delete a Page, destroy its hosted static files and cover, and unlink all messages (deleting a message removes only that link)")
    .option("--id <id>", "required Page id to delete")
    .action(async function (this: Command) {
      const id = this.opts().id;
      if (!id) throw new CliError("page delete: --id is required");
      printEnvelope({ success: await getApi().pageDelete({ id: String(id) }) });
    });
}
