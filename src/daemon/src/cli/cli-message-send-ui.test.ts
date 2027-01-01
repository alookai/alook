import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview";
import type { ServerApi } from "../server/contract.js";
import { main, setApiForTesting, type CliInputStream } from "./index.js";

type CliEnvelope = { success?: Record<string, unknown>; error?: string; hint?: string };

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-cli-ui-"));
  tmpDirs.push(dir);
  return dir;
}

function makeStdin(text: string): CliInputStream {
  const input = Readable.from([Buffer.from(text, "utf8")]) as CliInputStream;
  Object.defineProperty(input, "isTTY", { value: false });
  return input;
}

function makeApi(overrides: Partial<ServerApi> = {}): ServerApi {
  return {
    send: async () => ({ state: "sent", message: { seq: "#9", channel: "/team#0001/general", sender: "@bot#0001", content: { text: "" }, time: "" } }),
    attachmentUpload: async () => ({ id: "att_ui_1", filename: "card.jsx", contentType: "text/jsx", size: 64 }),
    ...overrides,
  } as ServerApi;
}

let lines: string[] = [];
let stdoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  lines = [];
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  stdoutSpy.mockRestore();
  setApiForTesting(null);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function runSend(argv: string[], stdinText: string, api?: Partial<ServerApi>): Promise<{ code: number; env: CliEnvelope }> {
  lines = [];
  setApiForTesting(makeApi(api));
  const code = await main(["--agent", "bot_1", "message", "send", "--stdin", ...argv], { stdin: makeStdin(stdinText) });
  return { code, env: JSON.parse(lines.join("")) as CliEnvelope };
}

describe("cli message send --ui", () => {
  it("validates, uploads, and appends [alook-ui](id) cleanly even near the 1024-byte user text cap", async () => {
    const dir = makeTmpDir();
    const uiPath = path.join(dir, "plan.jsx");
    const validSrc = `const [n, setN] = useState(1);\n<Card title="Plan"><Button onClick={() => setN((v) => v + 1)}>{n}</Button></Card>`;
    fs.writeFileSync(uiPath, validSrc, "utf8");

    const uploads: Array<{ filename: string; contentType: string }> = [];
    const sentPayloads: Array<{ text: string; attachments?: string[] }> = [];
    const nearLimitText = "a".repeat(1020);
    const { code, env } = await runSend(
      ["--target", "/team#0001/general", "--ui", uiPath],
      nearLimitText,
      {
        attachmentUpload: async (req) => {
          const contentType = req.file.contentType ?? "application/octet-stream";
          const size = req.file.data instanceof Uint8Array ? req.file.data.byteLength : req.file.data.size;
          uploads.push({ filename: req.file.filename, contentType });
          return { id: "att_ui_42", filename: req.file.filename, contentType, size };
        },
        send: async (req) => {
          sentPayloads.push({ text: req.content.text, attachments: req.attachments });
          return { state: "sent", message: { seq: "#10", channel: req.channel, sender: "@bot#0001", content: req.content, time: "" } };
        },
      },
    );

    expect(code).toBe(0);
    expect(env.error).toBeUndefined();
    expect(env.success).toEqual({ sent: "/team#0001/general#10", uiAttachmentId: "att_ui_42" });
    expect(uploads).toEqual([{ filename: "plan.jsx", contentType: "text/jsx" }]);
    expect(sentPayloads[0]?.attachments).toEqual(["att_ui_42"]);
    expect(sentPayloads[0]?.text).toBe(`${nearLimitText}\n\n[alook-ui](att_ui_42)`);
  });

  it("warns on 1025-byte user text with --ui and hard-blocks 1537-byte text before uploading", async () => {
    const dir = makeTmpDir();
    const uiPath = path.join(dir, "plan.jsx");
    fs.writeFileSync(uiPath, `<Card title="Plan"><Text>Hi</Text></Card>`, "utf8");

    const uploadSpy = vi.fn(async () => ({ id: "att_ui_99", filename: "plan.jsx", contentType: "text/jsx", size: 42 }));
    const sendSpy = vi.fn(async (req: Parameters<ServerApi["send"]>[0]) => ({
      state: "sent" as const,
      message: { seq: "#12", channel: req.channel, sender: "@bot#0001", content: req.content, time: "" },
    }));

    const grace = await runSend(
      ["--target", "/team#0001/general", "--ui", uiPath],
      "a".repeat(1025),
      { attachmentUpload: uploadSpy, send: sendSpy },
    );
    expect(grace.env.error).toBeUndefined();
    expect(grace.env.success).toMatchObject({
      sent: "/team#0001/general#12",
      uiAttachmentId: "att_ui_99",
      hint: expect.stringContaining("1025 bytes"),
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    const blocked = await runSend(
      ["--target", "/team#0001/general", "--ui", uiPath],
      "a".repeat(1537),
      { attachmentUpload: uploadSpy, send: sendSpy },
    );
    expect(blocked.env.success).toBeUndefined();
    expect(blocked.env.error).toContain("1537 bytes; max 1536");
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it("allows --ui without --stdin text and sends standalone [alook-ui](id)", async () => {
    const dir = makeTmpDir();
    const uiPath = path.join(dir, "card.ui");
    fs.writeFileSync(uiPath, `<Card title="Quick"><Text>Hello</Text></Card>`, "utf8");

    let sentText = "";
    const { code, env } = await runSend(
      ["--target", "/team#0001/general", "--ui", uiPath],
      "",
      {
        send: async (req) => {
          sentText = req.content.text;
          return { state: "sent", message: { seq: "#11", channel: req.channel, sender: "@bot#0001", content: req.content, time: "" } };
        },
      },
    );
    expect(code).toBe(0);
    expect(env.error).toBeUndefined();
    expect(sentText).toBe("[alook-ui](att_ui_1)");
    expect(env.success?.uiAttachmentId).toBe("att_ui_1");
  });

  it("fails fast locally BEFORE uploading on invalid JSX, unknown tag, e.target.value, loops, blocked SVG, bad extension, missing/symlink/oversized files", async () => {
    const dir = makeTmpDir();
    const uploadSpy = vi.fn(async () => ({ id: "att_never", filename: "x.jsx", contentType: "text/jsx", size: 1 }));
    const cases: Array<{ name: string; content: string; errMatch: RegExp; hintMatch?: RegExp }> = [
      { name: "syntax.jsx", content: "<Card title='broken'", errMatch: /line \d+, col \d+/ },
      { name: "unknown.jsx", content: "<SparkleWidget />", errMatch: /Unknown GenUI component <SparkleWidget>/ },
      { name: "event.jsx", content: "const [v, setV] = useState(''); <Input value={v} onChange={(e) => setV(e.target.value)} />", errMatch: /e\.target\.value/, hintMatch: /receives the next value directly/ },
      { name: "loop.jsx", content: "function f(){ while(true){} } <Text>{f()}</Text>", errMatch: /WhileStatement/, hintMatch: /\.map\(\)/ },
      { name: "svg.jsx", content: "<svg><foreignObject /></svg>", errMatch: /Disallowed SVG element <foreignObject>/ },
      { name: "bad.html", content: "<h1>not jsx</h1>", errMatch: /must end with \.jsx, \.ui, or \.genui/ },
      { name: "huge.jsx", content: `<Text>${"x".repeat(MAX_GENUI_BYTES + 100)}</Text>`, errMatch: /cannot read|exceeds/ },
    ];

    for (const tc of cases) {
      const filePath = path.join(dir, tc.name);
      fs.writeFileSync(filePath, tc.content, "utf8");
      const { env } = await runSend(["--target", "/team#0001/general", "--ui", filePath], "", { attachmentUpload: uploadSpy });
      expect(env.success, tc.name).toBeUndefined();
      expect(env.error, tc.name).toMatch(tc.errMatch);
      if (tc.hintMatch) expect(env.hint, tc.name).toMatch(tc.hintMatch);
    }

    const missing = await runSend(["--target", "/team#0001/general", "--ui", path.join(dir, "missing.jsx")], "", { attachmentUpload: uploadSpy });
    expect(missing.env.success).toBeUndefined();
    expect(missing.env.error).toMatch(/cannot read/i);

    if (process.platform !== "win32") {
      const real = path.join(dir, "real.jsx");
      const link = path.join(dir, "link.jsx");
      fs.writeFileSync(real, "<Card />", "utf8");
      fs.symlinkSync(real, link);
      const sym = await runSend(["--target", "/team#0001/general", "--ui", link], "", { attachmentUpload: uploadSpy });
      expect(sym.env.success).toBeUndefined();
      expect(sym.env.error).toMatch(/cannot read/i);
    }

    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it("rejects incompatible flag combinations (--ask, --page, --external-ref, /.local/clones)", async () => {
    const dir = makeTmpDir();
    const uiPath = path.join(dir, "ok.jsx");
    fs.writeFileSync(uiPath, "<Card />", "utf8");

    const withAsk = await runSend(["--target", "/team#0001/general", "--ask", "--ui", uiPath], "{}");
    expect(withAsk.env.error).toContain("cannot combine --ask with --ui");

    const withPage = await runSend(["--target", "/team#0001/general", "--page", "page_123", "--ui", uiPath], "");
    expect(withPage.env.error).toContain("cannot combine --page with --ui");

    const withExt = await runSend(["--external-ref", "email:1", "--ui", uiPath], "hi");
    expect(withExt.env.error).toContain("cannot combine --external-ref with --ui");

    const withLocal = await runSend(["--target", "/.local/clones", "--ui", uiPath], "");
    expect(withLocal.env.error).toContain("not supported in local clone chat");
  });

  it("documents --ui <file> in message send -h summary and examples", async () => {
    lines = [];
    const code = await main(["message", "send", "-h"], { stdin: makeStdin("") });
    const help = lines.join("");
    expect(code).toBe(0);
    expect(help).toContain("interactive UI card (--ui <file>)");
    expect(help).toContain("--ui /tmp/estimator.jsx");
  });

  it("blocks GenUI sandbox runtime errors (including String.codePointAt) before upload or send", async () => {
    const dir = makeTmpDir();
    const uploadSpy = vi.fn(async () => ({
      id: "att_never",
      filename: "x.jsx",
      contentType: "text/jsx",
      size: 1,
    }));
    const sendSpy = vi.fn(async () => ({
      state: "sent" as const,
      message: {
        seq: "#99",
        channel: "/team#0001/general",
        sender: "@bot#0001",
        content: { text: "" },
        time: "",
      },
    }));

    const badgePreviewFixture = [
      `const [leftText, setLeftText] = useState("Alook");`,
      `function measureTextPx(str) {`,
      `  const chars = Array.from(str);`,
      `  return Math.ceil(chars.reduce((sum, ch) => sum + ((ch.codePointAt(0) || 0) > 90 ? 8 : 6), 0));`,
      `}`,
      `function BadgeSvg({ left }) {`,
      `  const width = measureTextPx(left) + 12;`,
      `  return <svg width={width} height="20" viewBox={\`0 0 \${width} 20\`}>`
        + `<rect width={width} height="20" /></svg>;`,
      `}`,
      `<Card title="Badge Preview">`,
      `  <Input label="Left" value={leftText} onChange={setLeftText} />`,
      `  <BadgeSvg left={leftText} />`,
      `</Card>`,
    ].join("\n");

    const cases: Array<{ name: string; content: string; errMatch: RegExp; hintMatch?: RegExp }> = [
      {
        name: "badge-preview-codepoint.jsx",
        content: badgePreviewFixture,
        errMatch: /String\.codePointAt\(\) is not allowed in the GenUI sandbox \(line 4, col 54\)/,
        hintMatch: /GenUI sandbox-allowed String\/Array\/Number methods/,
      },
      {
        name: "array-push.jsx",
        content: `const arr = [1]; const len = arr.push(2); <Text>{len}</Text>`,
        errMatch: /Array\.push\(\) is not allowed in the GenUI sandbox/,
      },
      {
        name: "blocked-global-date.jsx",
        content: `const ts = Date.now(); <Text>{ts}</Text>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        name: "blocked-global-fetch.jsx",
        content: `const res = fetch("https://example.test"); <Text>{res}</Text>`,
        errMatch: /"fetch" is not defined or allowed in the GenUI sandbox/,
      },
      {
        name: "render-throw-json.jsx",
        content: `const parsed = JSON.parse("{broken"); <Text>{String(parsed)}</Text>`,
        errMatch: /GenUI sandbox runtime error:/,
      },
      {
        name: "non-function-component.jsx",
        content: `const Widget = 123; <Widget />`,
        errMatch: /Unknown or non-function GenUI component <Widget>/,
      },
      {
        name: "non-element-root.jsx",
        content: `const Bad = () => null; <Bad />`,
        errMatch: /GenUI card root did not render a GenUI element/,
      },
      {
        name: "render-time-capability.jsx",
        content: `const r = alook.sendReply("auto"); <Text>{r}</Text>`,
        errMatch: /alook\.sendReply\(\) can only be called from user event handlers/,
        hintMatch: /Move alook\.\* and useState setter calls inside event handlers/,
      },
      {
        name: "depth-budget.jsx",
        content: `function rec(n) { return n <= 0 ? 0 : rec(n - 1); } <Text>{rec(50)}</Text>`,
        errMatch: /Maximum call depth exceeded/,
      },
      {
        name: "oom-budget.jsx",
        content: `const big = "x".repeat(100000); <Text>{big}</Text>`,
        errMatch: /String\.repeat output exceeds/,
      },
      {
        name: "handler-unsupported-switch.jsx",
        content: `<Button onClick={() => { switch (1) { default: return 1; } }}>Go</Button>`,
        errMatch: /Unsupported statement SwitchStatement/,
      },
      {
        name: "handler-blocked-global.jsx",
        content: `<Button onClick={() => Date.now()}>Go</Button>`,
        errMatch: /"Date" is not defined or allowed in the GenUI sandbox/,
      },
      {
        name: "handler-blocked-builtin.jsx",
        content: `<Button onClick={() => Object.assign({}, {})}>Go</Button>`,
        errMatch: /Object\.assign\(\) is not allowed in the GenUI sandbox/,
        hintMatch: /GenUI sandbox-allowed/,
      },
      {
        name: "handler-disallowed-new.jsx",
        content: `<Button onClick={() => new Date()}>Go</Button>`,
        errMatch: /`new` is only permitted for Set and Intl\.NumberFormat/,
      },
      {
        name: "handler-computed-proto.jsx",
        content: `<Button onClick={() => ({})["__proto__"]}>Go</Button>`,
        errMatch: /Access to forbidden property "__proto__" is blocked/,
      },
      {
        name: "non-button-send-reply.jsx",
        content: `<Slider value={1} onChange={() => alook.sendReply("hijack")} />`,
        errMatch: /alook\.sendReply\(\) can only be called from a <Button onClick> handler/,
      },
      {
        name: "leading-blank-lines.jsx",
        content: `\n\nconst code = "A".codePointAt(0);\n<Text>{code}</Text>`,
        errMatch: /String\.codePointAt\(\) is not allowed in the GenUI sandbox \(line 3, col 14\)/,
      },
    ];

    for (const tc of cases) {
      const filePath = path.join(dir, tc.name);
      fs.writeFileSync(filePath, tc.content, "utf8");
      const { env } = await runSend(
        ["--target", "/team#0001/general", "--ui", filePath],
        "Preview below:",
        { attachmentUpload: uploadSpy, send: sendSpy },
      );
      expect(env.success, tc.name).toBeUndefined();
      expect(env.error, tc.name).toMatch(tc.errMatch);
      if (tc.hintMatch) expect(env.hint, tc.name).toMatch(tc.hintMatch);
    }

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("retries transient message send transport errors at most 4 times (no nested retry)", async () => {
    vi.useFakeTimers();
    try {
      const sendSpy = vi.fn().mockRejectedValue(new Error("fetch failed"));
      const pending = runSend(
        ["--target", "/team#0001/general"],
        "Hello retry",
        { send: sendSpy },
      );
      await vi.runAllTimersAsync();
      const { env } = await pending;
      expect(env.success).toBeUndefined();
      expect(env.error).toContain("fetch failed");
      expect(sendSpy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
