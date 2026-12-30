import type { AlookDocPageKind, AlookDocPageResult } from "@alook/shared";
import { Option, type Command } from "commander";
import type { ServerApi } from "../server/contract.js";
import type {
  LocalPagePreviewOptions,
  LocalPagePreviewResult,
  LocalSlidesCoverInput,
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
type LocalSlidesCoverCapturer = (input: LocalSlidesCoverInput, options?: LocalPagePreviewOptions) => Promise<LocalPagePreviewResult>;

let localPageCoverCapturerOverride: LocalPageCoverCapturer | null = null;
let localSlidesCoverCapturerOverride: LocalSlidesCoverCapturer | null = null;

export function setLocalPageCoverCapturerForTesting(fn: LocalPageCoverCapturer | null): void {
  localPageCoverCapturerOverride = fn;
}

export function setLocalSlidesCoverCapturerForTesting(fn: LocalSlidesCoverCapturer | null): void {
  localSlidesCoverCapturerOverride = fn;
}

async function readValidatedSlideImage(filePath: string, cmd: string, label: string) {
  const { lstat, readFile } = await import("node:fs/promises");
  const { sniffStickerImage } = await import("@alook/shared/community-meme");
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile()) throw new CliError(`${cmd}: ${label} must be a regular image file`);
  if (info.size === 0 || info.size > 5 * 1024 * 1024) throw new CliError(`${cmd}: ${label} must be 1 byte..5 MiB`);
  const data = new Uint8Array(await readFile(filePath));
  const sniffed = sniffStickerImage(data);
  if (!sniffed) throw new CliError(`${cmd}: ${label} must be PNG, JPEG, WebP, or GIF`);
  return { data, contentType: sniffed.contentType };
}

async function uploadDocBackedFile(
  api: ServerApi,
  agent: string,
  filePath: string,
  type: AlookDocPageKind,
  options: { title?: string } = {},
) {
  const { readFile } = await import("node:fs/promises");
  const { basename } = await import("node:path");
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const label = type === "dashboard" ? "dashboard JSON file" : type === "slides" ? "slides Markdown file" : "Markdown file";
  const bytes = new Uint8Array(await readFile(filePath));
  if (bytes.byteLength === 0) throw new CliError(`page upload: ${label} is empty`);
  if (bytes.byteLength > ALOOK_DOC_MAX_BYTES) throw new CliError(`page upload: ${label} exceeds 512 KiB limit`);
  if (type === "dashboard") {
    let raw: string;
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new CliError("page upload: dashboard file must be valid UTF-8 JSON");
    }
    const { parseDashboardContent } = await import("@alook/shared/dashboard");
    const parsed = parseDashboardContent(raw);
    if (!parsed.ok) throw new CliError(`page upload: invalid dashboard JSON: ${parsed.error}`);
  }
  const ext = type === "dashboard" ? ".json" : ".md";
  const base = basename(filePath);
  const filename = base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
  const contentType = type === "dashboard" ? "application/json" : "text/markdown";
  const uploaded = await api.attachmentUpload({
    agentId: agent,
    file: { data: bytes, filename, contentType },
  });
  const title = options.title?.trim() || undefined;
  return withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    type,
    ...(title ? { title } : {}),
  }));
}

async function resolveSlidesCover(
  input: LocalSlidesCoverInput,
  coverFile?: string,
): Promise<{ data: Uint8Array; contentType: string } | null> {
  if (coverFile !== undefined) {
    return (await import("./page-cover.js")).preparePageCover(coverFile);
  }
  if (localSlidesCoverCapturerOverride) {
    return localSlidesCoverCapturerOverride(input);
  }
  const preview = await import("./page-local-preview.js");
  if (!preview.findLocalBrowser()) {
    return null;
  }
  return preview.captureLocalSlidesPreview(input);
}

function formatPageDocResult(result: AlookDocPageResult): Record<string, unknown> {
  const { markdown, ...rest } = result;
  return { ...rest, content: markdown };
}

async function uploadCoverWithRollback(
  api: ServerApi,
  pageId: string,
  cover: { data: Uint8Array; contentType: string },
  opts: { kind: "Slides" | "Page"; isUpdate?: boolean },
) {
  try {
    await withTransientMutationRetry(() => api.pageCover({ id: pageId, data: cover.data, contentType: cover.contentType }));
  } catch (error) {
    if (opts.isUpdate) {
      throw new CliError(`${opts.kind} ${pageId} was updated; cover upload failed: ${(error as Error).message}. Retry with page write --id ${pageId} --dir <dir> --cover <image>.`);
    }
    const rolledBack = await api.pageDelete({ id: pageId }).then(() => true, () => false);
    if (rolledBack) {
      throw new CliError(`page upload: cover upload failed (${(error as Error).message}); rolled back ${opts.kind} creation. Retry page upload.`);
    }
    throw new CliError(`${opts.kind} ${pageId} was created; cover upload failed: ${(error as Error).message}. Delete it with page delete --id ${pageId} and re-upload.`);
  }
}

async function uploadSlidesSource(
  api: ServerApi,
  agent: string,
  targetPath: string,
  options: { title?: string; coverFile?: string } = {},
) {
  const { lstat, readdir, readFile } = await import("node:fs/promises");
  const { join, resolve } = await import("node:path");
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const { isSafeSlideAssetName } = await import("@alook/shared/slide-markdown");
  const title = options.title?.trim() || undefined;
  const full = resolve(targetPath);
  const stat = await lstat(full);
  if (stat.isSymbolicLink()) throw new CliError("page upload: --slides source cannot be a symbolic link");
  if (stat.isFile()) {
    const mdBytes = new Uint8Array(await readFile(full));
    if (mdBytes.byteLength === 0) throw new CliError("page upload: slides Markdown file is empty");
    if (mdBytes.byteLength > ALOOK_DOC_MAX_BYTES) throw new CliError("page upload: slides Markdown file exceeds 512 KiB limit");
    const markdown = new TextDecoder("utf-8").decode(mdBytes);
    const cover = await resolveSlidesCover({ markdown, title }, options.coverFile);
    const page = await uploadDocBackedFile(api, agent, full, "slides", { title });
    if (cover) await uploadCoverWithRollback(api, page.id, cover, { kind: "Slides" });
    return page;
  }
  if (!stat.isDirectory()) throw new CliError("page upload: --slides must be a Markdown file or directory");

  const slidesPath = join(full, "slides.md");
  const slidesStat = await lstat(slidesPath).catch(() => null);
  if (!slidesStat || slidesStat.isSymbolicLink() || !slidesStat.isFile()) {
    throw new CliError("page upload: --slides directory requires root slides.md");
  }
  const mdBytes = new Uint8Array(await readFile(slidesPath));
  if (mdBytes.byteLength === 0 || mdBytes.byteLength > ALOOK_DOC_MAX_BYTES) {
    throw new CliError("page upload: slides.md must be 1 byte..512 KiB");
  }
  const markdown = new TextDecoder("utf-8").decode(mdBytes);
  const { createPageZip } = await import("./page-zip.js");
  const { SLIDE_THEME_CSS_MAX_BYTES } = await import("@alook/shared/slide-theme-css");
  const entries: Array<{ path: string; data: Uint8Array }> = [{ path: "slides.md", data: mdBytes }];
  let themeCss: string | undefined;
  const themeCssPath = join(full, "theme.css");
  const themeCssStat = await lstat(themeCssPath).catch(() => null);
  if (themeCssStat) {
    if (themeCssStat.isSymbolicLink() || !themeCssStat.isFile()) {
      throw new CliError("page upload: theme.css must be a regular file");
    }
    if (themeCssStat.size > SLIDE_THEME_CSS_MAX_BYTES) {
      throw new CliError("page upload: theme.css exceeds 64 KiB limit");
    }
    const themeBytes = new Uint8Array(await readFile(themeCssPath));
    if (themeBytes.byteLength > 0) {
      entries.push({ path: "theme.css", data: themeBytes });
      themeCss = new TextDecoder("utf-8").decode(themeBytes);
    }
  }
  const assetsDir = join(full, "assets");
  const assetsStat = await lstat(assetsDir).catch(() => null);
  if (assetsStat?.isSymbolicLink()) {
    throw new CliError("page upload: assets directory cannot be a symbolic link");
  }
  let validatedAssetsDir: string | undefined;
  if (assetsStat?.isDirectory()) {
    validatedAssetsDir = assetsDir;
    const names = (await readdir(assetsDir)).sort();
    for (const name of names) {
      if (name.startsWith(".")) continue;
      if (!isSafeSlideAssetName(name)) throw new CliError(`page upload: invalid slide asset filename: ${name}`);
      const { data } = await readValidatedSlideImage(join(assetsDir, name), "page upload", `slide asset (${name})`);
      entries.push({ path: `assets/${name}`, data });
    }
  }
  const cover = await resolveSlidesCover({ markdown, themeCss, title, assetsDir: validatedAssetsDir }, options.coverFile);
  const zipBytes = createPageZip(entries, "slides");
  const uploaded = await api.attachmentUpload({
    agentId: agent,
    file: { data: zipBytes, filename: "slides.zip", contentType: "application/zip" },
  });
  const page = await withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    type: "slides",
    ...(title ? { title } : {}),
  }));
  if (cover) await uploadCoverWithRollback(api, page.id, cover, { kind: "Slides" });
  return page;
}

async function uploadPageAssetFile(api: ServerApi, pageId: string, filePath: string) {
  const { basename, resolve } = await import("node:path");
  if (!api.pageAssetUpload) throw new CliError("page asset upload: not supported by current API client");
  const full = resolve(filePath);
  const { data, contentType } = await readValidatedSlideImage(full, "page asset upload", "--file");
  return withTransientMutationRetry(() => api.pageAssetUpload!({
    id: pageId,
    data,
    contentType,
    filename: basename(full),
  }));
}

async function readMarkdownInput(opts: { file?: string; stdin?: boolean }, stdin: CliInputStream, commandName: string): Promise<string> {
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const filePath = typeof opts.file === "string" && opts.file.trim().length > 0 ? opts.file : undefined;
  const stdinSelected = Boolean(opts.stdin);
  if (Boolean(filePath) === stdinSelected) {
    throw new CliError(`${commandName}: pass exactly one of --file <path> or --stdin`);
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

async function uploadPageDirectory(
  api: ServerApi,
  agent: string,
  directory: string,
  options: { id?: string; coverFile?: string; title?: string; command?: string } = {},
) {
  if (options.id && !api.pageUpdate) {
    throw new CliError(`${options.command ?? "page write --id"}: not supported by current API client`);
  }
  const { preparePageDirectory } = await import("./page-directory.js");
  const prepared = await preparePageDirectory(directory);
  const cover = options.coverFile !== undefined
    ? await (await import("./page-cover.js")).preparePageCover(options.coverFile)
    : options.id
      ? null
      : await (
          localPageCoverCapturerOverride ?? (await import("./page-local-preview.js")).captureLocalPagePreview
        )(directory, { preparedType: prepared.type });
  const uploaded = await api.attachmentUpload({ agentId: agent, file: { data: prepared.bytes, filename: "page.zip", contentType: "application/zip" } });
  const title = options.title?.trim() || undefined;
  const page = options.id
    ? await withTransientMutationRetry(() => api.pageUpdate!({
        id: options.id!,
        archiveAttachmentId: uploaded.id,
        ...(title ? { title } : {}),
      }))
    : await withTransientMutationRetry(() => api.pageCreate({
        archiveAttachmentId: uploaded.id,
        ...(title ? { title } : {}),
      }));
  if (cover) await uploadCoverWithRollback(api, page.id, cover, { kind: "Page", isUpdate: Boolean(options.id) });
  return page;
}

export function registerPageCommands(program: Command, stdin: CliInputStream): void {
  const pageCommand = silentCommand(
    program,
    "page",
    "preview, upload, read, write, manage shared state, list, or delete Alook Pages (Docs, Slides, Dashboards, and static HTML) (preview|upload|read|write|state|list|delete)",
  ).addHelpText(
    "after",
    "\nRun `page <subcommand> -h` for flags and schemas, or see @alook-rich-format.md for workflows.",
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

  silentCommand(
    pageCommand,
    "upload",
    "create a new Alook Page (--file Doc | --slides Slides | --dashboard Dashboard | --dir static HTML) and return its reusable Page id",
  )
    .addOption(new Option("--id <id>", "deprecated alias for page write --id --dir").hideHelp())
    .option("--dir <directory>", "static HTML directory with root index.html (<= 16 MiB compressed, 32 MiB unpacked, 2,000 files)")
    .option("--file <path>", "UTF-8 Markdown file (.md, <= 512 KiB) to create an Alook Doc")
    .option("--slides <path>", "UTF-8 slides.md (<= 512 KiB) or directory with slides.md + optional theme.css (<= 64 KiB) + assets/*")
    .option("--dashboard <path>", "UTF-8 Dashboard JSON file (<= 512 KiB) to create an Alook Dashboard")
    .option("--title <title>", "optional display title (defaults to Markdown H1, index.html <title>, or filename)")
    .option("--cover <image>", "optional 16:10 cover override for --dir HTML Pages and --slides decks (PNG/JPEG/WebP, <= 2 MiB; auto-captured when omitted)")
    .addHelpText(
      "after",
      [
        "",
        "Dashboard JSON (--dashboard, <= 512 KiB): { description?, datasets: { <id>: { columns, rows, asOf? } }, filters?, widgets }",
        "  Columns: { key, label, type?: text|number|currency|percent|boolean, currency?: 3-letter ISO, unit? }",
        "    - percent uses points (114 -> 114.0%, not 1.14); multi-row percent widgets MUST set aggregate: \"avg\" (default is \"sum\").",
        "  Filters: [{ id, label, type?: select|search, field? }] (select requires field and filters datasets with that column; search filters all).",
        "  Widgets (span?: 3|4|6|12 on 12-col grid, no 8/9; aggregate?: sum|avg|count):",
        "    - metric: { id, type: \"metric\", dataset, value, compareBy?, changeLabel?, higherIsBetter?, title?, caption?, span?, aggregate? }",
        "      (compareBy groups rows in row order, displays last group, compares last 2 groups; percent delta renders as pp)",
        "    - bar|area|line|pie: { id, type, dataset, x, y: [col...], seriesBy?, stacked?, title?, caption?, span?, aggregate? } (seriesBy pivots y[0])",
        "    - progress: { id, type: \"progress\", dataset, x, value, target, title?, caption?, span?, aggregate? }",
        "    - table: { id, type: \"table\", dataset, columns?: [key...], sortBy?: { key, direction?: asc|desc }, title?, caption?, span? }",
        "    - text: { id, type: \"text\", text, title?, span? }",
        "  Example:",
        "    {\"description\":\"Q4 pulse\",\"datasets\":{\"kpi\":{\"columns\":[{\"key\":\"q\",\"label\":\"Q\"},{\"key\":\"arr\",\"label\":\"ARR\",\"type\":\"currency\"},"
          + "{\"key\":\"ndr\",\"label\":\"NDR\",\"type\":\"percent\"},{\"key\":\"reg\",\"label\":\"Region\"}],"
          + "\"rows\":[[\"Q3\",1200000,111,\"NA\"],[\"Q4\",1420000,114,\"NA\"]]}},"
          + "\"filters\":[{\"id\":\"reg\",\"label\":\"Region\",\"type\":\"select\",\"field\":\"reg\"}],"
          + "\"widgets\":[{\"id\":\"m1\",\"type\":\"metric\",\"dataset\":\"kpi\",\"value\":\"arr\",\"compareBy\":\"q\",\"title\":\"ARR\"},"
          + "{\"id\":\"m2\",\"type\":\"metric\",\"dataset\":\"kpi\",\"value\":\"ndr\",\"aggregate\":\"avg\",\"compareBy\":\"q\",\"title\":\"NDR\"},"
          + "{\"id\":\"c1\",\"type\":\"bar\",\"dataset\":\"kpi\",\"x\":\"q\",\"y\":[\"arr\"],\"seriesBy\":\"reg\",\"title\":\"ARR by Region\"}]}",
        "  Update via `page read --id <id>` (returns `content` + `etag`) then `page write --id <id> --if-match <etag> (--file <dashboard.json> | --stdin)`.",
      ].join("\n"),
    )
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = opts.id !== undefined ? String(opts.id).trim() : undefined;
      if (opts.id !== undefined && !id) {
        throw new CliError("page upload: --id cannot be empty");
      }
      const dir = opts.dir ? String(opts.dir) : undefined;
      const file = opts.file ? String(opts.file) : undefined;
      const slides = opts.slides ? String(opts.slides) : undefined;
      const dashboard = opts.dashboard ? String(opts.dashboard) : undefined;
      const selected = [dir, file, slides, dashboard].filter(Boolean).length;
      if (selected !== 1) {
        throw new CliError("page upload: pass exactly one of --dir, --file, --slides, or --dashboard");
      }
      if (!dir && !slides && opts.cover) {
        throw new CliError("page upload: --cover is only supported for --dir HTML Pages and --slides decks");
      }
      if (id && !dir) {
        throw new CliError(
          "page upload: --id is only supported for --dir static HTML Pages"
            + " (use `page write --id <id>` to update any Page in place)",
        );
      }
      const api = getApi();
      const agent = agentId(program.opts());
      const title = opts.title as string | undefined;
      const coverFile = opts.cover as string | undefined;
      const result = dashboard
        ? await uploadDocBackedFile(api, agent, dashboard, "dashboard", { title })
        : slides
          ? await uploadSlidesSource(api, agent, slides, { title, coverFile })
          : file
            ? await uploadDocBackedFile(api, agent, file, "docs", { title })
            : await uploadPageDirectory(api, agent, dir!, { id, coverFile, title, command: "page upload --id" });
      printEnvelope({ success: result });
    });

  const assetCommand = silentCommand(pageCommand, "asset", "upload page-scoped images for Alook Slides (upload)");
  silentCommand(assetCommand, "upload", "upload a PNG, JPEG, WebP, or GIF image (<= 5 MiB) to a Slides deck and return its relative ./assets/<name> path")
    .option("--id <id>", "required Slides Page id")
    .option("--file <path>", "required image file path (PNG, JPEG, WebP, or GIF, max 5 MiB)")
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = opts.id ? String(opts.id) : "";
      const file = opts.file ? String(opts.file) : "";
      if (!id) throw new CliError("page asset upload: --id is required");
      if (!file) throw new CliError("page asset upload: --file is required");
      printEnvelope({ success: await uploadPageAssetFile(getApi(), id, file) });
    });

  silentCommand(
    pageCommand,
    "read",
    "read a Doc, Slides, or Dashboard Page's current content and version lock (returns content, title, etag)",
  )
    .option("--id <id>", "required Page id")
    .action(async function (this: Command) {
      const id = this.opts().id;
      if (!id) throw new CliError("page read: --id is required");
      const api = getApi();
      if (!api.pageDocRead) throw new CliError("page read: not supported by current API client");
      printEnvelope({ success: formatPageDocResult(await api.pageDocRead({ id: String(id) })) });
    });

  silentCommand(
    pageCommand,
    "write",
    "update an existing Alook Page in place: Doc/Slides/Dashboard (--if-match <etag> + --file|--stdin; returns content, title, etag)"
      + " or static HTML (--dir <dir> [--cover <image>]); omitting --title preserves Dashboard/HTML title or derives Doc/Slides title from H1",
  )
    .option("--id <id>", "required Page id")
    .option("--if-match <etag>", "required version lock from page read for Doc/Slides/Dashboard updates (prevents overwriting concurrent edits)")
    .option("--file <path>", "UTF-8 file to write for Doc/Slides/Dashboard (mutually exclusive with --stdin and --dir)")
    .option("--stdin", "read UTF-8 content from non-TTY stdin for Doc/Slides/Dashboard (mutually exclusive with --file and --dir)")
    .option("--dir <directory>", "static HTML directory (root index.html) to update a static HTML Page in place (mutually exclusive with --file, --stdin, and --if-match)")
    .option("--cover <image>", "optional 16:10 cover image override for --dir static HTML updates (preserved when omitted)")
    .option("--title <title>", "optional updated display title (omitting preserves Dashboard/HTML title or derives Doc/Slides title from H1)")
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = opts.id !== undefined ? String(opts.id).trim() : "";
      const dir = opts.dir !== undefined ? String(opts.dir).trim() : undefined;
      const ifMatch = opts.ifMatch !== undefined ? String(opts.ifMatch).trim() : "";
      const title = opts.title !== undefined ? String(opts.title).trim() || undefined : undefined;
      const coverFile = opts.cover !== undefined ? String(opts.cover) : undefined;
      if (!id) throw new CliError("page write: --id is required");
      if (opts.dir !== undefined && !dir) throw new CliError("page write: --dir cannot be empty");
      if (opts.cover !== undefined && !coverFile?.trim()) throw new CliError("page write: --cover cannot be empty");
      const api = getApi();
      if (dir !== undefined) {
        if (opts.file !== undefined || opts.stdin || opts.ifMatch !== undefined) {
          throw new CliError("page write: --dir cannot be combined with --file, --stdin, or --if-match");
        }
        printEnvelope({
          success: await uploadPageDirectory(api, agentId(program.opts()), dir, {
            id,
            coverFile,
            title,
            command: "page write --id",
          }),
        });
        return;
      }
      if (coverFile !== undefined) throw new CliError("page write: --cover is only supported with --dir static HTML Pages");
      if (!ifMatch) throw new CliError("page write: --if-match <etag> is required");
      if (!api.pageDocWrite) throw new CliError("page write: not supported by current API client");
      const markdown = await readMarkdownInput(
        { file: opts.file as string | undefined, stdin: Boolean(opts.stdin) },
        stdin,
        "page write",
      );
      printEnvelope({
        success: formatPageDocResult(
          await api.pageDocWrite({
            id,
            markdown,
            ifMatch,
            ...(title ? { title } : {}),
          }),
        ),
      });
    });

  silentCommand(pageCommand, "list", "list Alook Pages (Docs, Slides, Dashboards, and static HTML) owned by this household, including unused uploads; return the total and message counts")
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

  const stateCommand = silentCommand(pageCommand, "state", "read or update shared JSON state (<= 64 KiB) for an interactive Alook Page (get|set)")
    .addHelpText("after", "\nConcurrency: writes require `--base-version <n>` from `page state get` (starts at 0). Updates push live to browsers and never wake bots.");

  silentCommand(stateCommand, "get", "read the current shared JSON state and version of an Alook Page")
    .option("--id <id>", "required Page id")
    .addHelpText("after", '\nReturns: {"success":{"pageId":"<id>","state":{...},"version":0,"updatedAt":null,"updatedBy":null,"canWrite":true}}')
    .action(async function (this: Command) {
      const id = String(this.opts().id ?? "").trim();
      if (!id) throw new CliError("page state get: --id is required");
      const api = getApi();
      if (!api.pageStateGet) throw new CliError("page state get: not supported by current API client");
      printEnvelope({ success: await api.pageStateGet({ id }) });
    });

  silentCommand(stateCommand, "set", "update shared JSON state with optimistic CAS locking (--base-version)")
    .option("--id <id>", "required Page id")
    .option("--base-version <n>", "required current integer version from `page state get` (0 for first write)")
    .option("--patch <json>", "inline JSON object to merge-patch (or full object with --replace); mutually exclusive with --file/--stdin")
    .option("--file <path>", "UTF-8 JSON object file (<= 64 KiB)")
    .option("--stdin", "read UTF-8 JSON object from piped stdin (<= 64 KiB)")
    .option("--replace", "replace entire state object instead of RFC 7396 merge-patching (null deletes keys)")
    .addHelpText("after", [
      "",
      'Returns: {"success":{"pageId":"<id>","state":{...},"version":1,"updatedAt":"...","updatedBy":"..."}}',
      'Conflict (409 STATE_VERSION_CONFLICT): returns `code`, `hint`, and `current` (`current.version`, `current.state`); merge and retry with `--base-version <current.version>`.',
    ].join("\n"))
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = String(opts.id ?? "").trim();
      if (!id) throw new CliError("page state set: --id is required");
      const baseVersion = Number(opts.baseVersion);
      if (!Number.isInteger(baseVersion) || baseVersion < 0) throw new CliError("page state set: --base-version must be a non-negative integer");
      const rawPatch = typeof opts.patch === "string" ? opts.patch : undefined;
      const filePath = typeof opts.file === "string" && opts.file.trim() ? opts.file : undefined;
      if ([Boolean(rawPatch), Boolean(filePath), Boolean(opts.stdin)].filter(Boolean).length !== 1) {
        throw new CliError("page state set: pass exactly one of --patch <json>, --file <path>, or --stdin");
      }
      const { ALOOK_PAGE_STATE_MAX_BYTES } = await import("@alook/shared");
      const rawJson = rawPatch ?? (await readLiteralInput({
        command: "page state set",
        stdinSelected: Boolean(opts.stdin),
        stdin,
        filePath,
        fileOption: "--file",
        maxBytes: ALOOK_PAGE_STATE_MAX_BYTES,
        strictUtf8: true,
        utf8ErrorLabel: "valid UTF-8 JSON",
      })) ?? "";
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        throw new CliError("page state set: payload must be valid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new CliError("page state set: payload must be a JSON object");
      const api = getApi();
      if (!api.pageStateSet) throw new CliError("page state set: not supported by current API client");
      const data = parsed as Record<string, unknown>;
      printEnvelope({ success: await api.pageStateSet({ id, baseVersion, ...(opts.replace ? { state: data, replace: true } : { patch: data }) }) });
    });
}
