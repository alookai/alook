import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { ALOOK_DOC_PAGE_KINDS, type AlookDocPageKind } from "@alook/shared";
import { GENUI_PREVIEW_RULES, INLINE_HTML_PREVIEW_RULES } from "@alook/shared/html-preview-rules";
import { registerCommunityCommands } from "../cli/cli-community-commands.js";
import { registerPageCommands } from "../cli/cli-page-commands.js";
import { prepareCloneWorkspace } from "../clones/workspace.js";
import { readBoundedRegularFileUtf8 } from "../util/security.js";
import { buildCliSystemPrompt } from "./system-prompt.js";
import {
  ALOOK_DOC_GUIDE_CONTENT,
  ALOOK_DOC_GUIDE_FILENAME,
  ALOOK_LOCAL_CLONES_GUIDE_CONTENT,
  ALOOK_LOCAL_CLONES_GUIDE_FILENAME,
  ALOOK_MEMORY_GUIDE_CONTENT,
  ALOOK_MEMORY_GUIDE_FILENAME,
  ALOOK_RICH_FORMAT_GUIDE_CONTENT,
  ALOOK_RICH_FORMAT_GUIDE_FILENAME,
  LEGACY_ALOOK_PAGE_GUIDE_CONTENT,
  LEGACY_ALOOK_PAGE_GUIDE_FILENAME,
  syncWorkspaceGuides,
} from "./workspace-guides.js";

describe("syncWorkspaceGuides", () => {
  it("writes managed guides, skips unchanged rewrites, and updates stale copies", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-workspace-guides-"));
    try {
      expect(syncWorkspaceGuides("")).toBe(false);
      expect(syncWorkspaceGuides(dir)).toBe(true);
      const richPath = join(dir, ALOOK_RICH_FORMAT_GUIDE_FILENAME);
      const docPath = join(dir, ALOOK_DOC_GUIDE_FILENAME);
      const clonesPath = join(dir, ALOOK_LOCAL_CLONES_GUIDE_FILENAME);
      const memoryPath = join(dir, ALOOK_MEMORY_GUIDE_FILENAME);
      expect(readFileSync(richPath, "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readFileSync(clonesPath, "utf8")).toBe(ALOOK_LOCAL_CLONES_GUIDE_CONTENT);
      expect(readFileSync(memoryPath, "utf8")).toBe(ALOOK_MEMORY_GUIDE_CONTENT);

      expect(syncWorkspaceGuides(dir)).toBe(false);

      writeFileSync(richPath, "stale rich guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(richPath, "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);

      writeFileSync(docPath, "stale doc guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);

      writeFileSync(clonesPath, "stale clones guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(clonesPath, "utf8")).toBe(ALOOK_LOCAL_CLONES_GUIDE_CONTENT);

      writeFileSync(memoryPath, "stale memory guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(memoryPath, "utf8")).toBe(ALOOK_MEMORY_GUIDE_CONTENT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents streamlined clone create -> lean @handle dispatch, clone list, and 32-clone cap", () => {
    const createCloneIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf("$ALOOK_CLI clone create");
    const briefIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf('message send --target "/.local/clones"');
    const listIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf("$ALOOK_CLI clone list");
    expect(createCloneIdx).toBeGreaterThan(-1);
    expect(briefIdx).toBeGreaterThan(createCloneIdx);
    expect(listIdx).toBeGreaterThan(briefIdx);
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("(up to 32 active)");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("no 1 KiB body cap");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("clone list --deleted");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("clone recover");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("--backend");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("--model");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("platform machine --backends");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("Inherit your own backend & model by default");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("omit `--backend` and `--model` on `clone create`");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("Only pass `--backend` or `--model` when your owner explicitly asks");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain('"Second-opinion review" --backend');
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("72h");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("ownerDmRef");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("clone_read_only");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("(up to 5 active)");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("Hand off the cloud ref, local paths, and gathered context");
  });

  it("includes active everyday memory curation and retains commit reset workflow in alook-memory.md", () => {
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("in the same turn — never wait for a reset or reminder");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("before ending the turn or clearing a mark");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toMatch(/update or replace obsolete or duplicate entries instead of appending/i);
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("one-off task status");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("exceeds ~16 KiB");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).not.toMatch(/\b(?:6|32) KiB/);
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("four sections (in order)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).not.toContain("three sections");
    const redLinesIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Red Lines`");
    const factsIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Facts`");
    const rulesIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Rules`");
    const experiencesIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Experiences`");
    expect(redLinesIdx).toBeGreaterThan(-1);
    expect(factsIdx).toBeGreaterThan(redLinesIdx);
    expect(rulesIdx).toBeGreaterThan(factsIdx);
    expect(experiencesIdx).toBeGreaterThan(rulesIdx);
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain(
      "never compress them into cryptic fragments, evict them into `experiences/`, or delete them unless your owner explicitly lifts or replaces them",
    );
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("## Reset yourself (commit)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("$ALOOK_CLI commit");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("Mark notes are visible to everyone with read access to that conversation (append-only history, PII-filtered)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("in the local-only `commit` log at session reset");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("into other channels or mark notes");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("into cloud channels or mark notes");
  });

  it("omits retired /.work/<id> Workbench thread refs and keeps private-ref leak guard in alook-doc.md", () => {
    expect(ALOOK_DOC_GUIDE_CONTENT).not.toContain("| /.work/<id> |");
    expect(ALOOK_DOC_GUIDE_CONTENT).not.toContain("| /.work/<id>#N |");
    expect(ALOOK_DOC_GUIDE_CONTENT).not.toContain("Workbench");
    expect(ALOOK_DOC_GUIDE_CONTENT).not.toContain("channel list --server .work");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("temporary group chat (`/.group/<id>`), `/.local/*`");
  });

  it("removes legacy alook-page.md only when it matches the previous managed content", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-workspace-guides-legacy-"));
    try {
      const legacyPath = join(dir, LEGACY_ALOOK_PAGE_GUIDE_FILENAME);
      writeFileSync(legacyPath, LEGACY_ALOOK_PAGE_GUIDE_CONTENT, "utf8");

      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
      expect(syncWorkspaceGuides(dir)).toBe(false);

      writeFileSync(legacyPath, "# Custom user notes\n", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(false);
      expect(readFileSync(legacyPath, "utf8")).toBe("# Custom user notes\n");

      rmSync(legacyPath);
      const otherPath = join(dir, "custom-target.md");
      writeFileSync(otherPath, LEGACY_ALOOK_PAGE_GUIDE_CONTENT, "utf8");
      symlinkSync(otherPath, legacyPath);
      expect(syncWorkspaceGuides(dir)).toBe(false);
      expect(existsSync(legacyPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes canonical INLINE_HTML_PREVIEW_RULES in rich-format guide", () => {
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(INLINE_HTML_PREVIEW_RULES);
  });

  it("places the 4-surface Choosing the right surface decision guide up front in alook-rich-format.md without duplication", () => {
    const surfaceIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Choosing the right surface");
    const genuiIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Interactive UI");
    const inlineIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Inline HTML");
    const askIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Ask for a decision");
    const pageIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Alook Page");
    expect(surfaceIdx).toBeGreaterThan(-1);
    expect(genuiIdx).toBeGreaterThan(surfaceIdx);
    expect(inlineIdx).toBeGreaterThan(genuiIdx);
    expect(askIdx).toBeGreaterThan(inlineIdx);
    expect(pageIdx).toBeGreaterThan(askIdx);
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).not.toContain("### Choosing the right surface");

    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(GENUI_PREVIEW_RULES);
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("--ui <file.jsx>");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("alook.sendReply");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("Alook Page — Dashboard");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("$ALOOK_CLI page upload --dashboard <dashboard.json>");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("Custom static or live-KV boards/apps updated in place");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("standalone shareable HTML/CSS/JS pages");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("General-purpose, long-lived single-page Markdown Docs for human online editing or public sharing");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("Alook Page — Skill");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("https://agentskills.io");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("All Alook Pages are **persistent cloud resources**");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("$ALOOK_CLI page write --id <page_id> --dir <dir>");
    const surfaceSection = ALOOK_RICH_FORMAT_GUIDE_CONTENT.slice(surfaceIdx, genuiIdx);
    expect(surfaceSection).toContain(
      "Write full channel/message refs (`msg_ref`) and `@mentions` as plain text (never inside backticks, never bare "
        + "`#N`) so Alook renders clickable pills.",
    );
  });

  it("covers every AlookDocPageKind across system-prompt, bound clone, alook-rich-format.md, and page upload -h without internal jargon", () => {
    const mainPrompt = buildCliSystemPrompt({});
    const boundClone = buildCliSystemPrompt(
      { agentName: "Nova", ownerHandle: "@alice#0001" },
      { clone: { cloneHandle: "Nova#1234#0001", parentHandle: "Nova#1234", purpose: "Task", ownerDmRef: "/.dm/alice#0001/#1" } },
    );
    const unboundClone = buildCliSystemPrompt(
      { agentName: "Nova", ownerHandle: "@alice#0001" },
      { clone: { cloneHandle: "Nova#1234#0001", parentHandle: "Nova#1234", purpose: "Task" } },
    );

    const program = new Command();
    registerPageCommands(program, process.stdin);
    const uploadCmd = program.commands.find((c) => c.name() === "page")?.commands.find((c) => c.name() === "upload");
    expect(uploadCmd).toBeDefined();
    let uploadHelp = "";
    uploadCmd!.configureOutput({ writeOut: (chunk) => { uploadHelp += chunk; } });
    uploadCmd!.outputHelp();

    // Scope system-prompt checks to the Alook Page surface sentence & capabilities row (never false-matching @alook-doc.md).
    const pageSurfaceLine = mainPrompt.split("\n").find((l) => l.includes("reserve **Alook Page**")) ?? "";
    const capabilitiesLine = mainPrompt.split("\n").find((l) => l.includes("-> `@alook-rich-format.md`")) ?? "";
    const boundMessagingLine = boundClone.split("\n").find((l) => l.startsWith("- **Messaging**:")) ?? "";
    const boundWakingLine = boundClone.split("\n").find((l) => l.includes("Page (Doc,")) ?? "";

    const kindChecks: Record<AlookDocPageKind, { labelPattern: RegExp; uploadFlag: string }> = {
      docs: { labelPattern: /\bdocs?\b/i, uploadFlag: "--file" },
      slides: { labelPattern: /\bslides\b/i, uploadFlag: "--slides" },
      dashboard: { labelPattern: /\bdashboards?\b/i, uploadFlag: "--dashboard" },
      skill: { labelPattern: /\bskills?\b/i, uploadFlag: "--skill" },
    };
    for (const kind of ALOOK_DOC_PAGE_KINDS) {
      const check = kindChecks[kind];
      expect(uploadHelp, `page upload -h must document ${kind}`).toContain(check.uploadFlag);
      expect(pageSurfaceLine, `system-prompt Alook Page sentence must mention ${kind}`).toMatch(check.labelPattern);
      expect(capabilitiesLine, `system-prompt capabilities row must mention ${kind}`).toMatch(check.labelPattern);
      expect(boundWakingLine, `clone waking line must mention ${kind}`).toMatch(check.labelPattern);
      expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT, `alook-rich-format.md must document ${kind}`).toContain(`page upload ${check.uploadFlag}`);
    }
    expect(boundMessagingLine).toContain("@alook-rich-format.md");
    expect(unboundClone).not.toContain("alook-rich-format.md");

    const bannedImplNoise = [
      "Tiptap",
      "@layer alook-base",
      "DM Sans",
      "Caveat",
      "Technostalgia",
      "50,000-step",
      "connect-src",
      "HTTP `422`",
      "80–2000px",
      "native React surface",
      "zero iframe",
      "E2EE",
      "8-char id",
      "16-letter App Password",
      "same OS user",
      "guardrail rather than an OS sandbox",
    ];
    const allSurfaces = [
      ["system-prompt (main)", mainPrompt],
      ["system-prompt (bound clone)", boundClone],
      ["system-prompt (unbound clone)", unboundClone],
      ["alook-rich-format.md", ALOOK_RICH_FORMAT_GUIDE_CONTENT],
      ["alook-doc.md", ALOOK_DOC_GUIDE_CONTENT],
      ["alook-local-clones.md", ALOOK_LOCAL_CLONES_GUIDE_CONTENT],
      ["alook-memory.md", ALOOK_MEMORY_GUIDE_CONTENT],
    ] as const;
    for (const [surfaceName, text] of allSurfaces) {
      for (const noise of bannedImplNoise) {
        expect(text, `${surfaceName} should omit ${noise}`).not.toContain(noise);
      }
    }

    // Cold-start clone must receive fresh read-only alook-rich-format.md even when mainWorkingDirectory has never synced guides.
    const emptyMainDir = mkdtempSync(join(tmpdir(), "alook-clone-guide-main-"));
    const cloneRoot = mkdtempSync(join(tmpdir(), "alook-clone-guide-root-"));
    try {
      const cloneDir = prepareCloneWorkspace(cloneRoot, "agent_1", "Nova#1234#0001", emptyMainDir);
      const cloneGuidePath = join(cloneDir, ALOOK_RICH_FORMAT_GUIDE_FILENAME);
      expect(readFileSync(cloneGuidePath, "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);
      if (process.platform !== "win32") {
        expect(lstatSync(cloneGuidePath).mode & 0o222).toBe(0);
      }
    } finally {
      rmSync(emptyMainDir, { recursive: true, force: true });
      rmSync(cloneRoot, { recursive: true, force: true });
    }
  });

  it("replaces symlinked or oversized managed guides without hanging and skips unsafe legacy guides", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-workspace-guides-safe-"));
    try {
      const docPath = join(dir, ALOOK_DOC_GUIDE_FILENAME);
      const legacyPath = join(dir, LEGACY_ALOOK_PAGE_GUIDE_FILENAME);
      const oversizedBytes = "x".repeat(200_000);
      if (process.platform !== "win32") {
        symlinkSync("/dev/zero", docPath);
        symlinkSync("/dev/zero", legacyPath);
        expect(readBoundedRegularFileUtf8(docPath, 128 * 1024)).toBeNull();
        expect(readBoundedRegularFileUtf8(legacyPath, 128 * 1024)).toBeNull();
      } else {
        writeFileSync(docPath, oversizedBytes, "utf8");
        writeFileSync(legacyPath, oversizedBytes, "utf8");
        expect(readBoundedRegularFileUtf8(docPath, 128 * 1024)).toBeNull();
        expect(readBoundedRegularFileUtf8(legacyPath, 128 * 1024)).toBeNull();
      }

      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(lstatSync(docPath).isSymbolicLink()).toBe(false);
      expect(lstatSync(docPath).isFile()).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readBoundedRegularFileUtf8(docPath, 128 * 1024)).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(lstatSync(legacyPath).isSymbolicLink() || lstatSync(legacyPath).size > 128 * 1024).toBe(true);
      if (process.platform === "win32") {
        expect(readFileSync(legacyPath, "utf8")).toBe(oversizedBytes);
      }
      expect(readdirSync(dir).filter((name) => name.includes(".tmp."))).toEqual([]);

      // Oversized regular guide is rejected by bounded read and atomically replaced
      writeFileSync(docPath, "y".repeat(200_000), "utf8");
      expect(readBoundedRegularFileUtf8(docPath, 128 * 1024)).toBeNull();
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readdirSync(dir).filter((name) => name.includes(".tmp."))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents /.dm/<peer>/#N in channel rename -h help output", () => {
    const program = new Command();
    registerCommunityCommands(program);
    const renameCmd = program.commands
      .find((cmd) => cmd.name() === "channel")
      ?.commands.find((cmd) => cmd.name() === "rename");
    expect(renameCmd).toBeDefined();
    let helpOutput = "";
    renameCmd!.configureOutput({
      writeOut: (chunk) => {
        helpOutput += chunk;
      },
    });
    renameCmd!.outputHelp();
    expect(helpOutput).toContain("/.dm/<peer>/#N");
  });

  it("documents local triggers under ## Triggers for yourself with built-in-first rule and CLI entry", () => {
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("## Triggers for yourself");
    expect(ALOOK_DOC_GUIDE_CONTENT).not.toContain("## External triggers for yourself");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("### Local script triggers (fallback when no built-in provider fits)");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("**When to use**");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("$ALOOK_CLI platform trigger --providers");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("$ALOOK_CLI platform trigger local");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("confirm with your owner before enabling a recurring watcher");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("$ALOOK_CLI platform trigger local create -h");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("$ALOOK_CLI platform trigger local test --file ./watch.ts");
  });

  it("documents HTML Live KV, Alook Game, Alook Skill, unified write permissions, literal SDK detection, and secret scan in alook-rich-format.md", () => {
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("Doc, Slides, Dashboard, Skill, HTML (static or live-KV), or Game");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("**Alook Page — HTML**");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("**Alook Game** (`--dir <dir> --type game`)");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("- **Alook Game (static or multiplayer HTML5)**:");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("  - **60fps runtime hygiene**:");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("cap canvas `dpr <= 2`");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("`<script src=\"/_alook/sdk.js\" defer></script>`");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("--players 2");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("window.alook.room");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("scores.submit(score, { board?, name?, meta? })");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).not.toContain("**Alook Page — Static HTML**");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("- **HTML Alook Page (static or dynamic)**:");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(
      "Never bundle secrets (`page upload/write --dir` rejects API keys/tokens/private keys).",
    );
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(
      "literal `window.alook.kv` / `alook.kv` / `alook?.kv` (no destructuring)",
    );
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("`kv.subscribe(cb)`");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain('`{type:"all",entries}`');
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain('`{type:"kv",op:"set"|"inc"|"del",key,value?}`');
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(
      "live KV works on public links while public sharing is on, disabling disconnects",
    );
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("`alook.ready()` resolves host info (`{isLive}`");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(
      "`alook.send({ text })` notifies the creator bot (in-app only; rejects on public links).",
    );
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("· `page kv` · `page access` (external write grants) · `page list`");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(
      "Read/write the same KV from CLI via `$ALOOK_CLI page kv get|set|inc|del --id <page_id>`",
    );
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(
      "external accounts and public links are read-only (multiplayer Game / live HTML `kv`/`room`/`scores` remain interactive)",
    );
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("$ALOOK_CLI page access list|grant|revoke --id <page_id>");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).not.toContain("- **Static HTML Alook Page**:");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).not.toContain("page state get");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("upload|write|kv|asset");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("upload|write|state|asset");
  });
});
