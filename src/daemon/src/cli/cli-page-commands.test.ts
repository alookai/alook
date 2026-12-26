import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      [["page", "-h"], ["state", "page state get", "/_alook/sdk.js", "--dashboard"]],
      [["page", "upload", "-h"], ["--dashboard", "Dashboard JSON"]],
      [["page", "state", "-h"], ["--base-version", "never wake bots", "get", "set"]],
      [["page", "state", "get", "-h"], ["Returns:", '"version":0', '"canWrite":true']],
      [["page", "state", "set", "-h"], ["--base-version", "--patch", "--file", "--stdin", "--replace", "STATE_VERSION_CONFLICT", "current.version"]],
    ] as const) {
      const cap = captureStdout();
      await main([...argv]);
      const help = cap.text();
      for (const s of snippets) expect(help).toContain(s);
      cap.restore();
    }
  });
});

const VALID_DASHBOARD_JSON = JSON.stringify({
  datasets: {
    kpi: {
      columns: [{ key: "month", label: "Month" }, { key: "mrr", label: "MRR", type: "currency" }],
      rows: [["Feb", 12500]],
    },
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
      expect(pageCreate).toHaveBeenCalledWith({
        archiveAttachmentId: "att_dash_1",
        type: "dashboard",
        title: "KPI Pulse",
      });
      expect(out).toMatchObject({ success: { id: "page_dash_1", type: "dashboard", title: "KPI Pulse" } });
    });
  });

  it("rejects invalid JSON and invalid dashboard schema before uploading", async () => {
    const attachmentUpload = vi.fn();
    const pageCreate = vi.fn();
    setApiForTesting({ attachmentUpload, pageCreate } as unknown as ServerApi);

    await withTempFile("broken.json", "{not-json", async (f) => {
      const res = await runCliJson(["page", "upload", "--dashboard", f]);
      expect(String(res.error)).toContain("Dashboard file is not valid JSON.");
    });
    await withTempFile("bad.json", JSON.stringify({ datasets: {}, widgets: [] }), async (f) => {
      const res = await runCliJson(["page", "upload", "--dashboard", f]);
      expect(String(res.error)).toContain("invalid dashboard JSON:");
    });
    expect(attachmentUpload).not.toHaveBeenCalled();
    expect(pageCreate).not.toHaveBeenCalled();
  });

  it("rejects --dashboard combined with mutually exclusive flags", async () => {
    const attachmentUpload = vi.fn();
    setApiForTesting({ attachmentUpload } as unknown as ServerApi);
    for (const [argv, expected] of [
      [["page", "upload", "--dashboard", "a.json", "--file", "b.md"], "pass exactly one of"],
      [["page", "upload", "--dashboard", "a.json", "--slides", "s.md"], "pass exactly one of"],
      [["page", "upload", "--dashboard", "a.json", "--cover", "c.png"], "--cover is only supported"],
      [["page", "upload", "--dashboard", "a.json", "--id", "pg_1"], "--id is only supported"],
    ] as const) {
      expect(String((await runCliJson([...argv])).error)).toContain(expected);
    }
    expect(attachmentUpload).not.toHaveBeenCalled();
  });
});
