import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDashboardContent } from "@alook/shared/dashboard";
import type { ServerApi } from "../server/contract";
import { main, setApiForTesting, type CliInputStream } from "./index";
import { createProxyServerApi } from "./proxy-server-api";

function captureStdout() {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return {
    text: () => chunks.join(""),
    json: () => JSON.parse(chunks.join("")) as Record<string, unknown>,
    restore: () => spy.mockRestore(),
  };
}

function makeStdin(text: string, isTTY = false): CliInputStream {
  const stream = Readable.from([Buffer.from(text, "utf8")]) as CliInputStream;
  Object.defineProperty(stream, "isTTY", { value: isTTY });
  return stream;
}

describe("CLI page kv commands", () => {
  afterEach(() => {
    setApiForTesting(null);
    vi.restoreAllMocks();
  });

  it("supports page kv get, set (--value, --stdin, --file, BOM), inc (--delta), and del", async () => {
    const pageKvGet = vi.fn(async (req: { id: string; key?: string }) =>
      req.key ? { key: req.key, value: 42 } : { entries: { score: 42 } },
    );
    const pageKvWrite = vi.fn(async (req: { id: string; op: string; key: string; value?: unknown; delta?: number }) =>
      req.op === "del"
        ? { key: req.key, deleted: true }
        : { key: req.key, value: req.op === "inc" ? 42 + (req.delta ?? 1) : req.value },
    );
    setApiForTesting({ pageKvGet, pageKvWrite } as unknown as ServerApi);

    // get all
    let cap = captureStdout();
    await main(["page", "kv", "get", "--id", "pg_1"]);
    expect(pageKvGet).toHaveBeenLastCalledWith({ id: "pg_1" });
    expect(cap.json()).toEqual({ success: { entries: { score: 42 } } });
    cap.restore();

    // get single key
    cap = captureStdout();
    await main(["page", "kv", "get", "--id", "pg_1", "--key", "score"]);
    expect(pageKvGet).toHaveBeenLastCalledWith({ id: "pg_1", key: "score" });
    expect(cap.json()).toEqual({ success: { key: "score", value: 42 } });
    cap.restore();

    // set --value
    cap = captureStdout();
    await main(["page", "kv", "set", "--id", "pg_1", "--key", "status", "--value", '{"done":true}']);
    expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "set", key: "status", value: { done: true } });
    expect(cap.json()).toEqual({ success: { key: "status", value: { done: true } } });
    cap.restore();

    // set --stdin (primitive JSON value)
    cap = captureStdout();
    await main(["page", "kv", "set", "--id", "pg_1", "--key", "flag", "--stdin"], {
      stdin: makeStdin("true"),
    });
    expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "set", key: "flag", value: true });
    cap.restore();

    // inc default delta + explicit delta
    cap = captureStdout();
    await main(["page", "kv", "inc", "--id", "pg_1", "--key", "score"]);
    expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "inc", key: "score" });
    expect(cap.json()).toEqual({ success: { key: "score", value: 43 } });
    cap.restore();

    cap = captureStdout();
    await main(["page", "kv", "inc", "--id", "pg_1", "--key", "score", "--delta", "5"]);
    expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "inc", key: "score", delta: 5 });
    expect(cap.json()).toEqual({ success: { key: "score", value: 47 } });
    cap.restore();

    // del
    cap = captureStdout();
    await main(["page", "kv", "del", "--id", "pg_1", "--key", "score"]);
    expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "del", key: "score" });
    expect(cap.json()).toEqual({ success: { key: "score", deleted: true } });
    cap.restore();

    // set --file (plain, UTF-8 BOM, invalid UTF-8)
    const tmpDir = await fsp.mkdtemp(join(tmpdir(), "alook-page-kv-cli-"));
    try {
      const jsonFile = join(tmpDir, "val.json");
      await fsp.writeFile(jsonFile, '{"fromFile":42}', "utf8");
      cap = captureStdout();
      await main(["page", "kv", "set", "--id", "pg_1", "--key", "cfg", "--file", jsonFile]);
      expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "set", key: "cfg", value: { fromFile: 42 } });
      cap.restore();

      const bomFile = join(tmpDir, "val-bom.json");
      const cjkLabel = "中文"; // cjk-fixture
      await fsp.writeFile(
        bomFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ label: cjkLabel }), "utf8")]),
      );
      cap = captureStdout();
      await main(["page", "kv", "set", "--id", "pg_1", "--key", "cfg", "--file", bomFile]);
      expect(pageKvWrite).toHaveBeenLastCalledWith({ id: "pg_1", op: "set", key: "cfg", value: { label: cjkLabel } });
      cap.restore();

      const badUtf8 = join(tmpDir, "bad-utf8.json");
      await fsp.writeFile(badUtf8, Buffer.from([0xff, 0xfe, 0x7b, 0x7d]));
      cap = captureStdout();
      await main(["page", "kv", "set", "--id", "pg_1", "--key", "cfg", "--file", badUtf8]);
      expect(String(cap.json().error)).toContain("valid UTF-8");
      cap.restore();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates flags/JSON and surfaces 403 NOT_LIVE from upstream", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      error: "Live disabled",
      code: "NOT_LIVE",
    }), { status: 403, headers: { "content-type": "application/json" } }));
    setApiForTesting(createProxyServerApi({ proxyUrl: "http://proxy.test", voucher: "vch_1", fetchImpl: fetchImpl as typeof fetch }));

    let cap = captureStdout();
    await main(["page", "kv", "get", "--id", "pg_1"]);
    expect(cap.json()).toEqual({ error: "Live disabled", code: "NOT_LIVE" });
    cap.restore();

    // Missing/bad inputs
    for (const [argv, expected] of [
      [["page", "kv", "get"], "--id is required"],
      [["page", "kv", "get", "--id", "pg_1", "--key", " "], "--key must be non-empty"],
      [["page", "kv", "set", "--key", "k", "--value", "1"], "--id is required"],
      [["page", "kv", "set", "--id", "pg_1", "--value", "1"], "--key is required"],
      [["page", "kv", "set", "--id", "pg_1", "--key", "k"], "pass exactly one of --value"],
      [["page", "kv", "set", "--id", "pg_1", "--key", "k", "--value", "{bad"], "value must be valid JSON"],
      [
        ["page", "kv", "set", "--id", "pg_1", "--key", "k", "--value", JSON.stringify("a".repeat(4100))],
        "4096 byte limit",
      ],
      [["page", "kv", "inc", "--key", "k"], "--id is required"],
      [["page", "kv", "inc", "--id", "pg_1"], "--key is required"],
      [["page", "kv", "inc", "--id", "pg_1", "--key", "k", "--delta", "NaN"], "--delta must be a finite number"],
      [["page", "kv", "inc", "--id", "pg_1", "--key", "k", "--delta", ""], "--delta must be a finite number"],
      [["page", "kv", "inc", "--id", "pg_1", "--key", "k", "--delta", "   "], "--delta must be a finite number"],
      [["page", "kv", "del", "--key", "k"], "--id is required"],
      [["page", "kv", "del", "--id", "pg_1"], "--key is required"],
    ] as const) {
      cap = captureStdout();
      await main([...argv]);
      expect(String(cap.json().error)).toContain(expected);
      cap.restore();
    }

    // Unsupported API client guards
    setApiForTesting({} as unknown as ServerApi);
    for (const argv of [
      ["page", "kv", "get", "--id", "pg_1"],
      ["page", "kv", "set", "--id", "pg_1", "--key", "k", "--value", "1"],
      ["page", "kv", "inc", "--id", "pg_1", "--key", "k"],
      ["page", "kv", "del", "--id", "pg_1", "--key", "k"],
    ] as const) {
      cap = captureStdout();
      await main([...argv]);
      expect(String(cap.json().error)).toContain("not supported");
      cap.restore();
    }
  });

  it("renders self-consistent help for page and page subcommands (upload, asset, access, read, write, list, kv)", async () => {
    for (const [argv, snippets] of [
      [
        ["page", "-h"],
        [
          "read/write live KV",
          "(preview|upload|asset|read|write|kv|access|list|delete)",
          "Skills",
          "--dashboard",
          "--skill",
          "asset",
          "access",
          "@alook-rich-format.md",
        ],
      ],
      [
        ["page", "upload", "-h"],
        [
          "--dashboard",
          "--skill",
          "SKILL.md",
          "https://agentskills.io",
          "Dashboard JSON",
          "no 8/9",
          "percent uses points",
          "compareBy",
          "seriesBy pivots y[0]",
          "Example:",
          "--stdin",
        ],
      ],
      [["page", "asset", "-h"], ["list", "upload", "download", "delete", "Doc, Slides, or Skill"]],
      [
        ["page", "asset", "upload", "-h"],
        ["--id", "--file", "--path", "--if-match", "Example: $ALOOK_CLI page asset upload"],
      ],
      [["page", "access", "-h"], ["list", "grant", "revoke", "Main bot only"]],
      [["page", "access", "grant", "-h"], ["--id", "--handle", "@name#NNNN"]],
      [["page", "access", "revoke", "-h"], ["--id", "--handle", "--user-id"]],
      [["page", "read", "-h"], ["Skill", "returns content, title, etag", "assets"]],
      [
        ["page", "write", "-h"],
        ["--dir", "--if-match", "Skill", "returns content, title, etag", "preserves Dashboard/HTML/Game title"],
      ],
      [["page", "list", "-h"], ["Skills", "page|game|docs|slides|dashboard|skill"]],
      [["page", "kv", "-h"], ["window.alook.kv", "never wake bots", "get", "set", "inc", "del"]],
      [["page", "kv", "get", "-h"], ["--id", "--key", '"entries"']],
      [
        ["page", "kv", "set", "-h"],
        ["--id", "--key", "--value", "--file", "--stdin", "Example: $ALOOK_CLI page kv set --id <id>"],
      ],
      [["page", "kv", "inc", "-h"], ["--id", "--key", "--delta"]],
      [["page", "kv", "del", "-h"], ["--id", "--key", '"deleted":true']],
    ] as const) {
      const cap = captureStdout();
      await main([...argv]);
      const help = cap.text();
      const normalized = help.replace(/\s+/g, " ");
      for (const s of snippets) expect(normalized, `${argv.join(" ")} missing ${s}`).toContain(s);
      if (argv[1] === "upload") {
        const optionsSection = help.split("Options:")[1]?.split("\nDashboard JSON")[0] ?? "";
        expect(optionsSection).not.toContain("--id <id>");
        expect(optionsSection).toContain("--skill <path>");
        const exampleMatch = help.match(/Example:\n\s+(\{[^\n]+\})/);
        expect(exampleMatch).not.toBeNull();
        expect(parseDashboardContent(exampleMatch![1]!).ok).toBe(true);
      }
      cap.restore();
    }
  });
});

const VALID_DASHBOARD_JSON = JSON.stringify({
  datasets: {
    kpi: { columns: [{ key: "month", label: "Month" }, { key: "mrr", label: "MRR", type: "currency" }], rows: [["Feb", 12500]] },
  },
  widgets: [{ id: "m1", type: "metric", title: "MRR", dataset: "kpi", value: "mrr" }],
});

async function withTempFile(name: string, content: string, fn: (file: string) => Promise<void>) {
  const dir = await fsp.mkdtemp(join(tmpdir(), "alook-dash-cli-"));
  try {
    const file = join(dir, name);
    await fsp.writeFile(file, content, "utf8");
    await fn(file);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function runCliJson(argv: string[]) {
  const cap = captureStdout();
  try {
    await main(["--agent", "bot_1", ...argv]);
    return cap.json();
  } finally {
    cap.restore();
  }
}

describe("CLI page upload --dashboard", () => {
  afterEach(() => {
    setApiForTesting(null);
    vi.restoreAllMocks();
  });

  it("uploads a valid dashboard JSON file with contentType application/json", async () => {
    const attachmentUpload = vi.fn(async () => ({ id: "att_dash_1" }));
    const pageCreate = vi.fn(async () => ({
      kind: "alook_page" as const, id: "page_dash_1", type: "dashboard", title: "KPI Pulse", excerpt: "MRR: $12.5K",
    }));
    setApiForTesting({ attachmentUpload, pageCreate } as unknown as ServerApi);
    await withTempFile("kpi.json", VALID_DASHBOARD_JSON, async (dashFile) => {
      const out = await runCliJson(["page", "upload", "--dashboard", dashFile, "--title", "KPI Pulse"]);
      expect(attachmentUpload).toHaveBeenCalledWith(expect.objectContaining({
        file: expect.objectContaining({ filename: "kpi.json", contentType: "application/json" }),
      }));
      expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "att_dash_1", type: "dashboard", title: "KPI Pulse" });
      expect(out).toMatchObject({ success: { id: "page_dash_1", type: "dashboard", title: "KPI Pulse" } });
    });
  });

  it("rejects invalid JSON, invalid dashboard schema, and mutually exclusive flags before upload", async () => {
    const attachmentUpload = vi.fn();
    const pageCreate = vi.fn();
    setApiForTesting({ attachmentUpload, pageCreate } as unknown as ServerApi);
    for (const [name, content, expected] of [
      ["broken.json", "{not-json", "Dashboard file is not valid JSON."],
      ["bad.json", JSON.stringify({ datasets: {}, widgets: [] }), "invalid dashboard JSON:"],
    ] as const) {
      await withTempFile(name, content, async (f) => {
        expect(String((await runCliJson(["page", "upload", "--dashboard", f])).error)).toContain(expected);
      });
    }
    for (const [argv, expected] of [
      [["page", "upload", "--dashboard", "a.json", "--file", "b.md"], "pass exactly one of"],
      [["page", "upload", "--dashboard", "a.json", "--slides", "s.md"], "pass exactly one of"],
      [["page", "upload", "--dashboard", "a.json", "--cover", "c.png"], "--cover is only supported"],
      [["page", "upload", "--dashboard", "a.json", "--id", "pg_1"], "--id is only supported"],
    ] as const) {
      expect(String((await runCliJson([...argv])).error)).toContain(expected);
    }
    expect(attachmentUpload).not.toHaveBeenCalled();
    expect(pageCreate).not.toHaveBeenCalled();
  });

  it("unifies page read/write output under content and supports page write --id --dir for static HTML", async () => {
    const attachmentUpload = vi.fn(async () => ({ id: "att_html_v2" }));
    const pageUpdate = vi.fn(async () => ({
      kind: "alook_page" as const, id: "page_html_1", type: "page", title: "Board v2",
    }));
    const pageDocRead = vi.fn(async () => ({
      id: "page_dash_1", type: "dashboard" as const, title: "Q4", markdown: VALID_DASHBOARD_JSON,
      etag: '"v1"', updatedAt: "2026-12-26T00:00:00.000Z", canEdit: true, canManageShare: true,
    }));
    const pageDocWrite = vi.fn(async (req: { id: string; markdown: string; ifMatch: string }) => ({
      id: req.id, type: "dashboard" as const, title: "Q4", markdown: req.markdown,
      etag: '"v2"', updatedAt: "2026-12-26T00:01:00.000Z", canEdit: true, canManageShare: true,
    }));
    setApiForTesting({ attachmentUpload, pageUpdate, pageDocRead, pageDocWrite } as unknown as ServerApi);

    const readOut = await runCliJson(["page", "read", "--id", "page_dash_1"]);
    expect(readOut.success).toMatchObject({ id: "page_dash_1", type: "dashboard", content: VALID_DASHBOARD_JSON, etag: '"v1"' });
    expect(readOut.success).not.toHaveProperty("markdown");

    await withTempFile("dash.json", VALID_DASHBOARD_JSON, async (dashFile) => {
      const writeOut = await runCliJson(["page", "write", "--id", "page_dash_1", "--if-match", '"v1"', "--file", dashFile]);
      expect(writeOut.success).toMatchObject({ id: "page_dash_1", content: VALID_DASHBOARD_JSON, etag: '"v2"' });
      expect(writeOut.success).not.toHaveProperty("markdown");
    });

    const htmlDir = await fsp.mkdtemp(join(tmpdir(), "alook-html-write-"));
    try {
      await fsp.writeFile(join(htmlDir, "index.html"), "<h1>v2</h1>", "utf8");
      const out = await runCliJson(["page", "write", "--id", "page_html_1", "--dir", htmlDir, "--title", "Board v2"]);
      expect(pageUpdate).toHaveBeenCalledWith({ id: "page_html_1", archiveAttachmentId: "att_html_v2", title: "Board v2" });
      expect(out).toEqual({ success: { kind: "alook_page", id: "page_html_1", type: "page", title: "Board v2" } });

      expect(String((await runCliJson(["page", "write", "--id", "page_html_1", "--dir", htmlDir, "--if-match", '"v1"'])).error))
        .toContain("cannot be combined");
      expect(String((await runCliJson(["page", "write", "--id", "page_html_1", "--dir", "   "])).error))
        .toContain("--dir cannot be empty");
      expect(String((await runCliJson(["page", "write", "--id", "page_html_1", "--dir", htmlDir, "--cover", "   "])).error))
        .toContain("--cover cannot be empty");
      expect(String((await runCliJson(["page", "write", "--id", "page_html_1", "--if-match", '"v1"', "--cover", "c.png"])).error))
        .toContain("--cover is only supported with --dir");
    } finally {
      await fsp.rm(htmlDir, { recursive: true, force: true });
    }
  });

  it("supports page upload --dir --type game, preserves game on page write, and validates --players", async () => {
    const attachmentUpload = vi.fn(async () => ({ id: "att_game_zip" }));
    const pageCreate = vi.fn(async () => ({
      kind: "alook_page" as const, id: "page_game_1", type: "game", title: "Duel",
    }));
    const pageUpdate = vi.fn(async () => ({
      kind: "alook_page" as const, id: "page_game_1", type: "game", title: "Duel v2",
    }));
    const pageCover = vi.fn(async () => ({ id: "page_game_1", etag: '"cov"' }));
    setApiForTesting({ attachmentUpload, pageCreate, pageUpdate, pageCover } as unknown as ServerApi);
    const { setLocalPageCoverCapturerForTesting } = await import("./cli-page-commands");
    const capturer = vi.fn(async () => ({
      data: new Uint8Array([137, 80, 78, 71]),
      contentType: "image/png" as const,
      type: "game",
      width: 1280,
      height: 800,
    }));
    setLocalPageCoverCapturerForTesting(capturer);

    const gameDir = await fsp.mkdtemp(join(tmpdir(), "alook-game-cli-"));
    try {
      await fsp.writeFile(join(gameDir, "index.html"), "<title>Duel</title><canvas></canvas>", "utf8");
      const up = await runCliJson(["page", "upload", "--dir", gameDir, "--type", "game", "--title", "Duel"]);
      expect(pageCreate).toHaveBeenCalledWith({ archiveAttachmentId: "att_game_zip", type: "game", title: "Duel" });
      expect(up).toEqual({ success: { kind: "alook_page", id: "page_game_1", type: "game", title: "Duel" } });

      const wr = await runCliJson(["page", "write", "--id", "page_game_1", "--dir", gameDir, "--title", "Duel v2"]);
      expect(pageUpdate).toHaveBeenCalledWith({
        id: "page_game_1", archiveAttachmentId: "att_game_zip", title: "Duel v2",
      });
      expect(wr).toEqual({ success: { kind: "alook_page", id: "page_game_1", type: "game", title: "Duel v2" } });

      // Explicit --type page overrides .artifact.json {"type":"game"} and forwards type: "page"
      await fsp.writeFile(join(gameDir, ".artifact.json"), JSON.stringify({ type: "game", title: "Duel" }), "utf8");
      await runCliJson(["page", "upload", "--dir", gameDir, "--type", "page", "--title", "ForcePage"]);
      expect(pageCreate).toHaveBeenLastCalledWith({
        archiveAttachmentId: "att_game_zip", type: "page", title: "ForcePage",
      });

      expect(String((await runCliJson(["page", "upload", "--dir", gameDir, "--type", "docs"])).error))
        .toContain("--type must be 'page' or 'game'");
      expect(String((await runCliJson(["page", "upload", "--file", "a.md", "--type", "game"])).error))
        .toContain("--type is only supported with --dir");
      const badPlayers = await runCliJson([
        "page", "preview", "--dir", gameDir, "--out", join(gameDir, "out.png"), "--players", "3",
      ]);
      expect(String(badPlayers.error)).toContain("--players must be 1 or 2");

      // Missing pageUpdate on API client fails cleanly
      setApiForTesting({ attachmentUpload, pageCreate } as unknown as ServerApi);
      expect(String((await runCliJson(["page", "write", "--id", "page_game_1", "--dir", gameDir])).error))
        .toContain("not supported by current API client");

      // Deterministic page preview CLI wiring (--players 2 and default --players 1) via capturer override
      capturer.mockClear();
      const outPng2p = join(gameDir, "preview-2p.png");
      const prev2p = await runCliJson(["page", "preview", "--dir", gameDir, "--out", outPng2p, "--players", "2"]);
      expect(capturer).toHaveBeenLastCalledWith(gameDir, { players: 2 });
      expect(prev2p).toEqual({
        success: {
          path: outPng2p,
          type: "game",
          contentType: "image/png",
          bytes: 4,
          width: 1280,
          height: 800,
        },
      });
      expect(Array.from(await fsp.readFile(outPng2p))).toEqual([137, 80, 78, 71]);

      const outPng1p = join(gameDir, "preview-1p.png");
      const prev1p = await runCliJson(["page", "preview", "--dir", gameDir, "--out", outPng1p]);
      expect(capturer).toHaveBeenLastCalledWith(gameDir, { players: 1 });
      expect(prev1p).toEqual({
        success: {
          path: outPng1p,
          type: "game",
          contentType: "image/png",
          bytes: 4,
          width: 1280,
          height: 800,
        },
      });
      expect(Array.from(await fsp.readFile(outPng1p))).toEqual([137, 80, 78, 71]);
      // Explicit empty --if-match on page asset upload MUST fail locally (never downgrade to unconditional overwrite)
      const uploadSpy = vi.fn();
      setApiForTesting({ pageAssetUpload: uploadSpy } as unknown as ServerApi);
      const emptyIfMatch = await runCliJson([
        "page", "asset", "upload", "--id", "pg_1", "--file", join(gameDir, "index.html"),
        "--path", "notes/a.txt", "--if-match", "   ",
      ]);
      expect(String(emptyIfMatch.error)).toContain("--if-match cannot be empty");
      expect(uploadSpy).not.toHaveBeenCalled();
    } finally {
      setLocalPageCoverCapturerForTesting(null);
      await fsp.rm(gameDir, { recursive: true, force: true });
    }
  });
});
