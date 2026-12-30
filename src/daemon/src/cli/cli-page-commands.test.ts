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

describe("CLI page state commands", () => {
  afterEach(() => {
    setApiForTesting(null);
    vi.restoreAllMocks();
  });

  it("supports page state get and page state set (--patch, --replace, --stdin, --file)", async () => {
    const pageStateGet = vi.fn(async () => ({
      pageId: "pg_1",
      state: { count: 1 },
      version: 1,
      updatedAt: "2026-12-23T00:00:00.000Z",
      updatedBy: "u_1",
      canWrite: true,
    }));
    const pageStateSet = vi.fn(async (req) => ({
      pageId: req.id,
      state: req.replace ? req.state! : { count: 1, ...(req.patch ?? {}) },
      version: req.baseVersion + 1,
      updatedAt: "2026-12-23T00:01:00.000Z",
      updatedBy: "bot_1",
    }));
    setApiForTesting({ pageStateGet, pageStateSet } as unknown as ServerApi);

    // get
    let cap = captureStdout();
    await main(["page", "state", "get", "--id", "pg_1"]);
    expect(cap.json()).toEqual({
      success: {
        pageId: "pg_1",
        state: { count: 1 },
        version: 1,
        updatedAt: "2026-12-23T00:00:00.000Z",
        updatedBy: "u_1",
        canWrite: true,
      },
    });
    cap.restore();

    // set --patch
    cap = captureStdout();
    await main(["page", "state", "set", "--id", "pg_1", "--base-version", "1", "--patch", '{"done":true}']);
    expect(pageStateSet).toHaveBeenLastCalledWith({ id: "pg_1", baseVersion: 1, patch: { done: true } });
    expect(cap.json()).toMatchObject({ success: { version: 2, state: { count: 1, done: true } } });
    cap.restore();

    // set --replace --stdin
    cap = captureStdout();
    await main(["page", "state", "set", "--id", "pg_1", "--base-version", "2", "--replace", "--stdin"], {
      stdin: makeStdin('{"fresh":true}'),
    });
    expect(pageStateSet).toHaveBeenLastCalledWith({
      id: "pg_1",
      baseVersion: 2,
      state: { fresh: true },
      replace: true,
    });
    expect(cap.json()).toMatchObject({ success: { version: 3, state: { fresh: true } } });
    cap.restore();

    // set --file
    const tmpDir = await fsp.mkdtemp(join(tmpdir(), "alook-page-state-cli-"));
    try {
      const jsonFile = join(tmpDir, "state.json");
      await fsp.writeFile(jsonFile, '{"fromFile":42}', "utf8");
      cap = captureStdout();
      await main(["page", "state", "set", "--id", "pg_1", "--base-version", "3", "--file", jsonFile]);
      expect(pageStateSet).toHaveBeenLastCalledWith({ id: "pg_1", baseVersion: 3, patch: { fromFile: 42 } });
      expect(cap.json()).toMatchObject({ success: { version: 4 } });
      cap.restore();
      // set --file with UTF-8 BOM
      const bomFile = join(tmpDir, "state-bom.json");
      const cjkLabel = "中文"; // cjk-fixture
      await fsp.writeFile(
        bomFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ label: cjkLabel }), "utf8")]),
      );
      cap = captureStdout();
      await main(["page", "state", "set", "--id", "pg_1", "--base-version", "4", "--file", bomFile]);
      expect(pageStateSet).toHaveBeenLastCalledWith({ id: "pg_1", baseVersion: 4, patch: { label: cjkLabel } });
      expect(cap.json()).toMatchObject({ success: { version: 5 } });
      cap.restore();

      // set --file with invalid UTF-8 fails closed
      const badUtf8 = join(tmpDir, "bad-utf8.json");
      await fsp.writeFile(badUtf8, Buffer.from([0xff, 0xfe, 0x7b, 0x7d]));
      cap = captureStdout();
      await main(["page", "state", "set", "--id", "pg_1", "--base-version", "5", "--file", badUtf8]);
      expect(String(cap.json().error)).toContain("valid UTF-8");
      cap.restore();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates flags/JSON and surfaces 409 STATE_VERSION_CONFLICT with code, hint, and current", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      error: "Page was updated by someone else",
      code: "STATE_VERSION_CONFLICT",
      hint: "Re-read current state (version 5) with `page state get --id pg_1` (or inspect `current`), merge your changes, and retry with `--base-version 5`.",
      current: { state: { step: 5 }, version: 5, updatedAt: "2026-12-23T00:05:00.000Z", updatedBy: "u_2" },
    }), { status: 409, headers: { "content-type": "application/json" } }));
    setApiForTesting(createProxyServerApi({ proxyUrl: "http://proxy.test", voucher: "vch_1", fetchImpl: fetchImpl as typeof fetch }));

    let cap = captureStdout();
    await main(["page", "state", "set", "--id", "pg_1", "--base-version", "4", "--patch", '{"step":6}']);
    expect(cap.json()).toEqual({
      error: "Page was updated by someone else",
      code: "STATE_VERSION_CONFLICT",
      hint: "Re-read current state (version 5) with `page state get --id pg_1` (or inspect `current`), merge your changes, and retry with `--base-version 5`.",
      current: { state: { step: 5 }, version: 5, updatedAt: "2026-12-23T00:05:00.000Z", updatedBy: "u_2" },
    });
    cap.restore();

    // Missing/bad inputs
    for (const [argv, expected] of [
      [["page", "state", "get"], "--id is required"],
      [["page", "state", "set", "--id", "pg_1", "--base-version", "-1", "--patch", "{}"], "--base-version must be a non-negative integer"],
      [["page", "state", "set", "--id", "pg_1", "--base-version", "0"], "pass exactly one of --patch"],
      [["page", "state", "set", "--id", "pg_1", "--base-version", "0", "--patch", "[]"], "payload must be a JSON object"],
      [["page", "state", "set", "--id", "pg_1", "--base-version", "0", "--patch", "{bad"], "payload must be valid JSON"],
    ] as const) {
      cap = captureStdout();
      await main([...argv]);
      expect(String(cap.json().error)).toContain(expected);
      cap.restore();
    }
  });

  it("renders self-consistent help for page, page state, page state get, and page state set", async () => {
    for (const [argv, snippets] of [
      [["page", "-h"], ["state", "--dashboard", "@alook-rich-format.md"]],
      [["page", "upload", "-h"], ["--dashboard", "Dashboard JSON", "no 8/9", "percent uses points", "compareBy", "seriesBy pivots y[0]", "Example:", "--stdin"]],
      [["page", "read", "-h"], ["returns content, title, etag"]],
      [["page", "write", "-h"], ["--dir", "--if-match", "returns content, title, etag", "preserves Dashboard/HTML title or derives Doc/Slides title from H1"]],
      [["page", "state", "-h"], ["--base-version", "never wake bots", "get", "set"]],
      [["page", "state", "get", "-h"], ["Returns:", '"version":0', '"canWrite":true']],
      [["page", "state", "set", "-h"], ["--base-version", "--patch", "--file", "--stdin", "--replace", "STATE_VERSION_CONFLICT", "current.version"]],
    ] as const) {
      const cap = captureStdout();
      await main([...argv]);
      const help = cap.text();
      const normalized = help.replace(/\s+/g, " ");
      for (const s of snippets) expect(normalized).toContain(s);
      if (argv[1] === "upload") {
        const optionsSection = help.split("Options:")[1]?.split("Dashboard JSON")[0] ?? "";
        expect(optionsSection).not.toContain("--id <id>");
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
});
