import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
  AlookDocPageKind,
  AlookDocPageResult,
  AlookPageType,
} from "@alook/shared";
import {
  inferSkillAssetContentType,
  isSafePageAssetPath,
  PAGE_BUNDLE_POLICIES,
  PAGE_ZIP_MAX_BYTES,
  PAGE_ZIP_MAX_UNPACKED_BYTES,
} from "@alook/shared/skill-markdown";
import { isSafeSlideAssetName } from "@alook/shared/slide-markdown";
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
  const { sniffStickerImage } = await import("@alook/shared/community-meme");
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile()) throw new CliError(`${cmd}: ${label} must be a regular image file`);
  if (info.size === 0 || info.size > 5 * 1024 * 1024) throw new CliError(`${cmd}: ${label} must be 1 byte..5 MiB`);
  const data = new Uint8Array(await readFile(filePath));
  const sniffed = sniffStickerImage(data);
  if (!sniffed) throw new CliError(`${cmd}: ${label} must be PNG, JPEG, WebP, or GIF`);
  return { data, contentType: sniffed.contentType };
}

async function uploadAndCreateDocPage(
  api: ServerApi,
  agent: string,
  file: { data: Uint8Array; filename: string; contentType: string },
  type: AlookDocPageKind,
  title?: string,
) {
  const uploaded = await api.attachmentUpload({ agentId: agent, file });
  return withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    type,
    ...(title ? { title } : {}),
  }));
}

const DOC_FILE_LABEL: Record<AlookDocPageKind, string> = {
  dashboard: "dashboard JSON file",
  slides: "slides Markdown file",
  skill: "SKILL.md file",
  docs: "Markdown file",
};

async function uploadDocBackedFile(
  api: ServerApi,
  agent: string,
  filePath: string,
  type: AlookDocPageKind,
  options: { title?: string } = {},
) {
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const label = DOC_FILE_LABEL[type];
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
  return uploadAndCreateDocPage(api, agent, { data: bytes, filename, contentType }, type, options.title?.trim());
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

async function readRootMarkdown(dir: string, filename: string, flag: string, strictUtf8 = false) {
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const filePath = join(dir, filename);
  const st = await lstat(filePath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new CliError(`page upload: ${flag} directory requires root ${filename}`);
  }
  const bytes = new Uint8Array(await readFile(filePath));
  if (bytes.byteLength === 0 || bytes.byteLength > ALOOK_DOC_MAX_BYTES) {
    throw new CliError(`page upload: ${filename} must be 1 byte..512 KiB`);
  }
  try {
    return { filePath, bytes, markdown: new TextDecoder("utf-8", { fatal: strictUtf8 }).decode(bytes) };
  } catch {
    throw new CliError(`page upload: ${filename} must be valid UTF-8`);
  }
}

async function uploadDocZipArchive(
  api: ServerApi,
  agent: string,
  entries: Array<{ path: string; data: Uint8Array }>,
  type: "slides" | "skill",
  title?: string,
  maxBytes?: number,
) {
  const { createPageZip } = await import("./page-zip.js");
  const zipBytes = createPageZip(entries, type);
  if (maxBytes && zipBytes.byteLength > maxBytes) {
    throw new CliError(`page upload: ${type} archive exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
  }
  return uploadAndCreateDocPage(
    api, agent, { data: zipBytes, filename: `${type}.zip`, contentType: "application/zip" }, type, title,
  );
}

async function uploadSlidesSource(
  api: ServerApi,
  agent: string,
  targetPath: string,
  options: { title?: string; coverFile?: string } = {},
) {
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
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

  const { bytes: mdBytes, markdown } = await readRootMarkdown(full, "slides.md", "--slides");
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
  const page = await uploadDocZipArchive(api, agent, entries, "slides", title);
  if (cover) await uploadCoverWithRollback(api, page.id, cover, { kind: "Slides" });
  return page;
}

const SKILL_IGNORED_NAMES = new Set(["node_modules", "__macosx", ".ds_store", "thumbs.db"]);

async function uploadSkillSource(
  api: ServerApi,
  agent: string,
  targetPath: string,
  options: { title?: string } = {},
) {
  const title = options.title?.trim() || undefined;
  const full = resolve(targetPath);
  const stat = await lstat(full);
  if (stat.isSymbolicLink()) throw new CliError("page upload: --skill source cannot be a symbolic link");
  if (stat.isFile()) return uploadDocBackedFile(api, agent, full, "skill", { title });
  if (!stat.isDirectory()) throw new CliError("page upload: --skill must be a SKILL.md file or directory");

  const { filePath: skillMdPath, bytes: mdBytes } = await readRootMarkdown(full, "SKILL.md", "--skill", true);
  const entries: Array<{ path: string; data: Uint8Array }> = [{ path: "SKILL.md", data: mdBytes }];
  const seen = new Set<string>();
  let totalUnpacked = mdBytes.byteLength;
  const skillPolicy = PAGE_BUNDLE_POLICIES.skill;
  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      if (name.startsWith(".") || SKILL_IGNORED_NAMES.has(name.toLowerCase())) continue;
      const abs = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (rel.toLowerCase() === "skill.md") continue;
      const st = await lstat(abs);
      if (st.isSymbolicLink()) throw new CliError(`page upload: skill asset cannot be a symbolic link: ${rel}`);
      if (st.isDirectory()) {
        if (depth >= 4) throw new CliError(`page upload: skill directory exceeds max depth 4: ${rel}`);
        await walk(abs, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      if (!isSafePageAssetPath(rel, skillPolicy.entryFileName)) {
        throw new CliError(`page upload: invalid skill asset path: ${rel}`);
      }
      if (seen.has(rel.toLowerCase())) throw new CliError(`page upload: duplicate skill asset path: ${rel}`);
      if (entries.length - 1 >= skillPolicy.maxAssets) {
        throw new CliError(`page upload: skill directory exceeds ${skillPolicy.maxAssets} assets`);
      }
      if (st.size > skillPolicy.maxAssetBytes) {
        throw new CliError(`page upload: skill asset exceeds 2 MiB limit: ${rel}`);
      }
      const data = new Uint8Array(await readFile(abs));
      totalUnpacked += data.byteLength;
      if (totalUnpacked > PAGE_ZIP_MAX_UNPACKED_BYTES) {
        throw new CliError("page upload: skill directory unpacked size exceeds 32 MiB limit");
      }
      seen.add(rel.toLowerCase());
      entries.push({ path: rel, data });
    }
  };
  await walk(full, "", 1);
  if (entries.length === 1) return uploadDocBackedFile(api, agent, skillMdPath, "skill", { title });
  return uploadDocZipArchive(api, agent, entries, "skill", title, PAGE_ZIP_MAX_BYTES);
}

async function uploadPageAssetFile(
  api: ServerApi,
  pageId: string,
  filePath: string,
  assetPath?: string,
  ifMatch?: string,
) {
  if (!api.pageAssetUpload) throw new CliError("page asset upload: not supported by current API client");
  const full = resolve(filePath);
  if (assetPath !== undefined) {
    const relPath = assetPath.trim();
    if (!isSafePageAssetPath(relPath)) throw new CliError(`page asset upload: invalid asset path: ${relPath}`);
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isFile()) throw new CliError("page asset upload: --file must be a regular file");
    if (info.size > 5 * 1024 * 1024) throw new CliError("page asset upload: asset must be at most 5 MiB");
    const data = new Uint8Array(await readFile(full));
    return withTransientMutationRetry(() => api.pageAssetUpload!({
      id: pageId, data, contentType: inferSkillAssetContentType(relPath), filename: basename(full), path: relPath,
      ...(ifMatch !== undefined ? { ifMatch } : {}),
    }));
  }
  const { data, contentType } = await readValidatedSlideImage(full, "page asset upload", "--file");
  return withTransientMutationRetry(() =>
    api.pageAssetUpload!({ id: pageId, data, contentType, filename: basename(full) }),
  );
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
  options: { id?: string; coverFile?: string; title?: string; type?: "page" | "game"; command?: string } = {},
) {
  if (options.id && !api.pageUpdate) {
    throw new CliError(`${options.command ?? "page write --id"}: not supported by current API client`);
  }
  const { preparePageDirectory } = await import("./page-directory.js");
  const prepared = await preparePageDirectory(directory, options.type);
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
        ...(options.type || prepared.type === "game" ? { type: prepared.type } : {}),
        ...(title ? { title } : {}),
      }));
  if (cover) await uploadCoverWithRollback(api, page.id, cover, { kind: "Page", isUpdate: Boolean(options.id) });
  return page;
}

export function registerPageCommands(program: Command, stdin: CliInputStream): void {
  const pageCommand = silentCommand(
    program,
    "page",
    "preview, upload, manage assets, read, write, read/write live KV, manage write access, list, or delete Alook Pages "
    + "(Docs, Slides, Dashboards, Skills, HTML, and Games) (preview|upload|asset|read|write|kv|access|list|delete)",
  ).addHelpText(
    "after",
    "\nRun `page <subcommand> -h` for flags and schemas, or see @alook-rich-format.md for workflows.",
  );

  silentCommand(
    pageCommand,
    "preview",
    "render a local HTML Page or Game directory (requiring root index.html) at 16:10, "
      + "save a screenshot to --out, and automatically shut down the temporary browser and local server",
  )
    .requiredOption("--dir <directory>", "local HTML Page or Game directory containing index.html")
    .option("--out <path>", "required destination image path for the rendered 16:10 screenshot")
    .option(
      "--players <count>",
      "simulated local players: 1 (default) or 2 (side-by-side split with live room & scores sync)",
    )
    .action(async function (this: Command) {
      const opts = this.opts();
      if (!opts.out) throw new CliError("page preview: --out <path> is required");
      const rawPlayers = opts.players === undefined ? "1" : String(opts.players).trim();
      if (rawPlayers !== "1" && rawPlayers !== "2") throw new CliError("page preview: --players must be 1 or 2");
      const { writeLocalPagePreviewFile } = await import("./page-local-preview.js");
      const players = rawPlayers === "2" ? 2 : 1;
      const result = await writeLocalPagePreviewFile(
        String(opts.dir),
        String(opts.out),
        { players },
        localPageCoverCapturerOverride ?? undefined,
      );
      printEnvelope({ success: result });
    });

  silentCommand(
    pageCommand,
    "upload",
    "create a new Alook Page (--file Doc | --slides Slides | --dashboard Dashboard | --skill Skill | --dir HTML/Game) "
      + "and return its reusable Page id",
  )
    .addOption(new Option("--id <id>", "deprecated alias for page write --id --dir").hideHelp())
    .option(
      "--dir <directory>",
      "HTML Page or Game directory with root index.html (<= 16 MiB compressed, 32 MiB unpacked, 2,000 files)",
    )
    .option("--file <path>", "UTF-8 Markdown file (.md, <= 512 KiB) to create an Alook Doc")
    .option("--slides <path>", "UTF-8 slides.md (<= 512 KiB) or directory with slides.md + optional theme.css (<= 64 KiB) + assets/*")
    .option("--dashboard <path>", "UTF-8 Dashboard JSON file (<= 512 KiB) to create an Alook Dashboard")
    .option(
      "--skill <path>",
      "UTF-8 SKILL.md (<= 512 KiB) or Skill directory with root SKILL.md + optional supporting files "
        + "(<= 40 files, <= 2 MiB/file, depth <= 4, <= 16 MiB zip / 32 MiB unpacked; dotfiles/node_modules ignored)",
    )
    .option("--type <type>", "artifact type for --dir uploads: page (default) or game")
    .option(
      "--title <title>",
      "optional display title (defaults to SKILL.md frontmatter name, Markdown H1, index.html <title>, or filename)",
    )
    .option(
      "--cover <image>",
      "optional 16:10 cover override for --dir HTML/Game Pages and --slides decks "
        + "(PNG/JPEG/WebP, <= 2 MiB; auto-captured when omitted)",
    )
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
        "",
        "Skill (--skill): standard Agent Skills package (SKILL.md with YAML frontmatter `name` & `description` + optional supporting files; https://agentskills.io).",
        "  Update SKILL.md via `page read --id <id>` -> `page write --id <id> --if-match <etag> (--file SKILL.md | --stdin)`, and supporting files via `page asset`.",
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
      const skill = opts.skill ? String(opts.skill) : undefined;
      const selected = [dir, file, slides, dashboard, skill].filter(Boolean).length;
      if (selected !== 1) {
        throw new CliError("page upload: pass exactly one of --dir, --file, --slides, --dashboard, or --skill");
      }
      if (!dir && !slides && opts.cover) {
        throw new CliError("page upload: --cover is only supported for --dir HTML Pages and --slides decks");
      }
      const dirType = opts.type !== undefined ? String(opts.type).trim() : undefined;
      if (dirType !== undefined && dirType !== "page" && dirType !== "game") {
        throw new CliError("page upload: --type must be 'page' or 'game'");
      }
      if (dirType && !dir) throw new CliError("page upload: --type is only supported with --dir");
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
        : skill
          ? await uploadSkillSource(api, agent, skill, { title })
          : slides
            ? await uploadSlidesSource(api, agent, slides, { title, coverFile })
            : file
              ? await uploadDocBackedFile(api, agent, file, "docs", { title })
              : await uploadPageDirectory(api, agent, dir!, {
                  id,
                  coverFile,
                  title,
                  type: dirType as "page" | "game" | undefined,
                  command: "page upload --id",
                });
      printEnvelope({ success: result });
    });

  const reqOpt = (cmd: string, val: unknown, flag: string) => {
    const s = typeof val === "string" ? val.trim() : "";
    if (!s) throw new CliError(`${cmd}: ${flag} is required`);
    return s;
  };
  const reqApi = <T>(cmd: string, fn: T | undefined): T => {
    if (!fn) throw new CliError(`${cmd}: not supported by current API client`);
    return fn;
  };
  const assetCommand = silentCommand(
    pageCommand,
    "asset",
    "list, upload, download, or delete supporting files on Doc, Slides, or Skill Pages (list|upload|download|delete)",
  );
  silentCommand(assetCommand, "list", "list supporting files attached to a Doc, Slides, or Skill Page")
    .option("--id <id>", "required Page id")
    .action(async function (this: Command) {
      const id = reqOpt("page asset list", this.opts().id, "--id");
      const fn = reqApi("page asset list", getApi().pageAssetList);
      printEnvelope({ success: await fn({ id }) });
    });
  silentCommand(
    assetCommand,
    "upload",
    "upload or update a supporting file on a Doc/Slides/Skill Page (--path <rel_path>) or a Slides image",
  )
    .option("--id <id>", "required Page id")
    .option("--file <path>", "required local file path")
    .option(
      "--path <rel_path>",
      "relative path inside the Page bundle (e.g. scripts/run.py; <= 40 files & <= 2 MiB/file on Doc/Skill, <= 5 MiB on Slides, depth <= 4); omit for Slides image upload",
    )
    .option("--if-match <etag>", "optional optimistic concurrency ETag for in-place asset update")
    .addHelpText(
      "after",
      "\nExample: $ALOOK_CLI page asset upload --id <page_id> --file ./run.py --path scripts/run.py",
    )
    .action(async function (this: Command) {
      const o = this.opts();
      const id = reqOpt("page asset upload", o.id, "--id");
      const file = reqOpt("page asset upload", o.file, "--file");
      const assetPath = o.path !== undefined ? String(o.path) : undefined;
      let ifMatch: string | undefined;
      if (o.ifMatch !== undefined) {
        ifMatch = String(o.ifMatch).trim();
        if (!ifMatch) throw new CliError("page asset upload: --if-match cannot be empty");
      }
      printEnvelope({ success: await uploadPageAssetFile(getApi(), id, file, assetPath, ifMatch) });
    });
  const reqIdAndPath = (cmd: string, o: Record<string, unknown>) => {
    const id = reqOpt(cmd, o.id, "--id");
    const assetPath = reqOpt(cmd, o.path, "--path");
    if (!isSafePageAssetPath(assetPath)) throw new CliError(`${cmd}: invalid asset path: ${assetPath}`);
    return { id, assetPath };
  };
  silentCommand(
    assetCommand,
    "download",
    "download an attached supporting file from a Doc/Slides/Skill Page to a local file",
  )
    .option("--id <id>", "required Page id")
    .option("--path <rel_path>", "required relative asset path (e.g. scripts/run.py)")
    .option("--out <path>", "required local destination file path")
    .action(async function (this: Command) {
      const o = this.opts();
      const fn = reqApi("page asset download", getApi().pageAssetDownload);
      const { id, assetPath } = reqIdAndPath("page asset download", o);
      const destPath = reqOpt("page asset download", o.out, "--out");
      printEnvelope({ success: await fn({ id, path: assetPath, destPath }) });
    });
  silentCommand(assetCommand, "delete", "delete a supporting file from a Doc/Slides/Skill Page")
    .option("--id <id>", "required Page id")
    .option("--path <rel_path>", "required relative asset path (e.g. scripts/run.py)")
    .action(async function (this: Command) {
      const fn = reqApi("page asset delete", getApi().pageAssetDelete);
      const { id, assetPath } = reqIdAndPath("page asset delete", this.opts());
      printEnvelope({ success: await fn({ id, path: assetPath }) });
    });

  const accessCommand = silentCommand(
    pageCommand,
    "access",
    "list, grant, or revoke explicit external write access on any Alook Page (list|grant|revoke)",
  ).addHelpText(
    "after",
    "\nBy default only the owner and household bots can edit a Page; external accounts are read-only unless granted here. Main bot only.",
  );
  silentCommand(accessCommand, "list", "list explicit external writers for a Page")
    .option("--id <id>", "required Page id")
    .action(async function (this: Command) {
      const id = reqOpt("page access list", this.opts().id, "--id");
      const fn = reqApi("page access list", getApi().pageWriterList);
      printEnvelope({ success: await fn({ id }) });
    });
  silentCommand(accessCommand, "grant", "grant write access on a Page to a specific external handle (name#NNNN)")
    .option("--id <id>", "required Page id")
    .option("--handle <handle>", "required user or bot handle (name#NNNN or @name#NNNN)")
    .action(async function (this: Command) {
      const o = this.opts();
      const id = reqOpt("page access grant", o.id, "--id");
      const handle = reqOpt("page access grant", o.handle, "--handle");
      const fn = reqApi("page access grant", getApi().pageWriterGrant);
      printEnvelope({ success: await fn({ id, handle }) });
    });
  silentCommand(accessCommand, "revoke", "revoke write access on a Page by handle or user id")
    .option("--id <id>", "required Page id")
    .option("--handle <handle>", "user or bot handle (name#NNNN or @name#NNNN) to revoke")
    .option("--user-id <userId>", "exact user id to revoke")
    .action(async function (this: Command) {
      const o = this.opts();
      const id = reqOpt("page access revoke", o.id, "--id");
      const handle = typeof o.handle === "string" && o.handle.trim() ? o.handle.trim().replace(/^@/, "") : undefined;
      let userId = typeof o.userId === "string" && o.userId.trim() ? o.userId.trim() : undefined;
      if (Boolean(handle) === Boolean(userId)) {
        throw new CliError("page access revoke: pass exactly one of --handle <name#NNNN> or --user-id <id>");
      }
      const api = getApi();
      const revoke = reqApi("page access revoke", api.pageWriterRevoke);
      if (handle) {
        const list = reqApi("page access revoke", api.pageWriterList);
        const { writers } = await list({ id });
        const match = writers.find((w) => w.handle.toLowerCase() === handle.toLowerCase());
        if (!match) throw new CliError(`page access revoke: writer not found: ${handle}`);
        userId = match.userId;
      }
      printEnvelope({ success: await revoke({ id, userId: userId! }) });
    });

  silentCommand(
    pageCommand,
    "read",
    "read a Doc, Slides, Dashboard, or Skill Page's current content and version lock "
      + "(returns content, title, etag; Doc/Slides/Skill also return assets)",
  )
    .option("--id <id>", "required Page id")
    .action(async function (this: Command) {
      const id = reqOpt("page read", this.opts().id, "--id");
      const pageDocRead = reqApi("page read", getApi().pageDocRead);
      printEnvelope({ success: formatPageDocResult(await pageDocRead({ id })) });
    });

  silentCommand(
    pageCommand,
    "write",
    "update an existing Alook Page in place: Doc/Slides/Dashboard/Skill "
      + "(--if-match <etag> + --file|--stdin; returns content, title, etag; preserves supporting files) "
      + "or HTML/Game (--dir <dir> [--cover <image>]); omitting --title preserves "
      + "Dashboard/HTML/Game title or derives Doc/Slides/Skill title from frontmatter/H1",
  )
    .option("--id <id>", "required Page id")
    .option(
      "--if-match <etag>",
      "required version lock from page read for Doc/Slides/Dashboard/Skill updates",
    )
    .option(
      "--file <path>",
      "UTF-8 file to write for Doc/Slides/Dashboard/Skill (mutually exclusive with --stdin/--dir)",
    )
    .option("--stdin", "read UTF-8 content from non-TTY stdin for Doc/Slides/Dashboard/Skill")
    .option(
      "--dir <directory>",
      "HTML/Game directory (root index.html) to update in place "
        + "(mutually exclusive with --file, --stdin, and --if-match)",
    )
    .option(
      "--cover <image>",
      "optional 16:10 cover image override for --dir HTML/Game updates (preserved when omitted)",
    )
    .option(
      "--title <title>",
      "optional updated display title "
        + "(omitting preserves Dashboard/HTML/Game title or derives Doc/Slides/Skill title from frontmatter/H1)",
    )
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

  silentCommand(
    pageCommand,
    "list",
    "list Alook Pages (Docs, Slides, Dashboards, Skills, HTML, and Games) owned by this household, "
      + "including unused uploads; return the total and message counts",
  )
    .option("--type <type>", "filter by page type (page|game|docs|slides|dashboard|skill)")
    .option("--limit <n>", "page size, 1..100 (default 50)")
    .option("--cursor <cursor>", "nextCursor from the previous result")
    .action(async function (this: Command) {
      const opts = this.opts();
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
        throw new CliError("page list: --limit must be an integer from 1 to 100");
      }
      let pageType: AlookPageType | undefined;
      if (opts.type !== undefined) {
        const { ALOOK_PAGE_TYPES } = await import("@alook/shared");
        const raw = String(opts.type).trim();
        if (!(ALOOK_PAGE_TYPES as readonly string[]).includes(raw)) {
          throw new CliError(`page list: --type must be one of ${ALOOK_PAGE_TYPES.join(", ")}`);
        }
        pageType = raw as AlookPageType;
      }
      printEnvelope({
        success: await getApi().pageList({
          ...(pageType ? { type: pageType } : {}),
          ...(limit === undefined ? {} : { limit }),
          ...(opts.cursor ? { cursor: String(opts.cursor) } : {}),
        }),
      });
    });

  silentCommand(
    pageCommand,
    "delete",
    "permanently delete a Page, destroy its hosted files and cover, and unlink all messages "
      + "(deleting a message removes only that link)",
  )
    .option("--id <id>", "required Page id to delete")
    .action(async function (this: Command) {
      const id = this.opts().id;
      if (!id) throw new CliError("page delete: --id is required");
      printEnvelope({ success: await getApi().pageDelete({ id: String(id) }) });
    });

  const kvCommand = silentCommand(
    pageCommand,
    "kv",
    "read or mutate live KV state for an interactive Alook Page (get|set|inc|del)",
  ).addHelpText(
    "after",
    "\nRequires a live Page (uses `window.alook.kv`). Updates push live to connected browsers and never wake bots.",
  );

  const requireKvTarget = (cmd: string, opts: { id?: unknown; key?: unknown }) => {
    const id = reqOpt(cmd, opts.id, "--id");
    const key = reqOpt(cmd, opts.key, "--key");
    return { id, key, pageKvWrite: reqApi(cmd, getApi().pageKvWrite) };
  };

  silentCommand(kvCommand, "get", "read all live KV entries or one key of an Alook Page")
    .option("--id <id>", "required Page id")
    .option("--key <key>", "optional KV key (omit to read all entries)")
    .addHelpText("after", '\nReturns: {"success":{"entries":{...}}} or {"success":{"key":"<k>","value":...}}')
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = reqOpt("page kv get", opts.id, "--id");
      const key = typeof opts.key === "string" ? opts.key.trim() : undefined;
      if (opts.key !== undefined && !key) throw new CliError("page kv get: --key must be non-empty");
      const pageKvGet = reqApi("page kv get", getApi().pageKvGet);
      printEnvelope({ success: await pageKvGet({ id, ...(key !== undefined ? { key } : {}) }) });
    });

  silentCommand(kvCommand, "set", "set a live KV key to a JSON value (<= 4 KiB)")
    .option("--id <id>", "required Page id")
    .option("--key <key>", "required KV key")
    .option("--value <json>", "inline JSON value (mutually exclusive with --file/--stdin)")
    .option("--file <path>", "UTF-8 JSON value file (<= 4 KiB)")
    .option("--stdin", "read UTF-8 JSON value from piped stdin (<= 4 KiB)")
    .addHelpText(
      "after",
      '\nReturns: {"success":{"key":"<k>","value":...}}\n'
      + 'Example: $ALOOK_CLI page kv set --id <id> --key status --value \'{"done":true}\'',
    )
    .action(async function (this: Command) {
      const opts = this.opts();
      const { id, key, pageKvWrite } = requireKvTarget("page kv set", opts);
      const rawVal = typeof opts.value === "string" ? opts.value : undefined;
      const filePath = typeof opts.file === "string" && opts.file.trim() ? opts.file : undefined;
      if ([rawVal !== undefined, Boolean(filePath), Boolean(opts.stdin)].filter(Boolean).length !== 1) {
        throw new CliError("page kv set: pass exactly one of --value <json>, --file <path>, or --stdin");
      }
      const { ALOOK_PAGE_KV_MAX_VALUE_BYTES } = await import("@alook/shared");
      if (rawVal !== undefined && Buffer.byteLength(rawVal, "utf8") > ALOOK_PAGE_KV_MAX_VALUE_BYTES) {
        throw new CliError(`page kv set: --value exceeds ${ALOOK_PAGE_KV_MAX_VALUE_BYTES} byte limit`);
      }
      const rawJson = rawVal ?? (await readLiteralInput({
        command: "page kv set",
        stdinSelected: Boolean(opts.stdin),
        stdin,
        filePath,
        fileOption: "--file",
        maxBytes: ALOOK_PAGE_KV_MAX_VALUE_BYTES,
        strictUtf8: true,
        utf8ErrorLabel: "valid UTF-8 JSON",
      })) ?? "";
      let value: unknown;
      try {
        value = JSON.parse(rawJson);
      } catch {
        throw new CliError("page kv set: value must be valid JSON");
      }
      printEnvelope({ success: await pageKvWrite({ id, op: "set", key, value }) });
    });

  silentCommand(kvCommand, "inc", "atomically increment a numeric live KV key")
    .option("--id <id>", "required Page id")
    .option("--key <key>", "required KV key")
    .option("--delta <n>", "numeric delta (default 1)")
    .addHelpText("after", '\nReturns: {"success":{"key":"<k>","value":...}}')
    .action(async function (this: Command) {
      const opts = this.opts();
      const { id, key, pageKvWrite } = requireKvTarget("page kv inc", opts);
      const rawDelta = opts.delta === undefined ? undefined : String(opts.delta).trim();
      const delta = rawDelta === undefined ? undefined : (rawDelta === "" ? Number.NaN : Number(rawDelta));
      if (delta !== undefined && !Number.isFinite(delta)) {
        throw new CliError("page kv inc: --delta must be a finite number");
      }
      printEnvelope({
        success: await pageKvWrite({ id, op: "inc", key, ...(delta !== undefined ? { delta } : {}) }),
      });
    });

  silentCommand(kvCommand, "del", "delete a live KV key")
    .option("--id <id>", "required Page id")
    .option("--key <key>", "required KV key")
    .addHelpText("after", '\nReturns: {"success":{"key":"<k>","deleted":true}}')
    .action(async function (this: Command) {
      const { id, key, pageKvWrite } = requireKvTarget("page kv del", this.opts());
      printEnvelope({ success: await pageKvWrite({ id, op: "del", key }) });
    });
}
