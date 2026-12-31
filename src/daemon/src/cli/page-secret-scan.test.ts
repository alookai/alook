import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { preparePageDirectory } from "./page-directory.js";
import { assertNoPageSecrets, scanTextForSecret } from "./page-secret-scan.js";

const roots: string[] = [];
const enc = (s: string) => new TextEncoder().encode(s);
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });

describe("page-secret-scan", () => {
  it.each([
    [`cmt_${"a1b2c3d4e5f6g7h8"}`, "cmt_"], [`aac_${"abcdef0123456789"}`, "aac_"],
    [`sk-${"AbCdEfGhIj1234567890XYZ"}`, "OpenAI"], [`sk-proj-${"AbCdEfGhIj1234567890_-xyz"}`, "OpenAI"],
    [`sk-ant-${"api03-AbCdEfGhIj1234567890"}`, "Anthropic"], [`ghp_${"AbCdEfGhIjKlMnOpQrSt12"}`, "ghp_"],
    [`gho_${"AbCdEfGhIjKlMnOpQrSt12"}`, "gho_"], [`github_pat_${"11AA22BB33CC44DD55EE_xyz"}`, "github_pat_"],
    [`AIza${"SyA1234567890abcdefGHIJKL_-1234"}`, "AIza"], ["AKIA1234567890ABCDEF", "AKIA"],
    [`xoxb-${"1234567890-1234567890-abcdef"}`, "xoxb-"], [`xoxp-${"1234567890-1234567890-abcdef"}`, "xoxp-"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "PEM"],
  ])("detects plaintext secret (%s)", (secret, labelPart) => {
    expect(scanTextForSecret(`const k = "${secret}";`)).toContain(labelPart);
  });

  it("scans inline base64 URIs, skips binaries/benign text, never echoes secrets, and runs in O(N)", async () => {
    const secret = "sk-proj-DO_NOT_ECHO_THIS_SECRET_9876543210";
    let errMsg = "";
    try { assertNoPageSecrets([{ path: "app.js", data: enc(`const K = "${secret}";`) }]); }
    catch (e) { errMsg = (e as Error).message; }
    expect(errMsg).toContain("app.js");
    expect(errMsg).not.toContain(secret);

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
    const b64Secret = Buffer.from(`const k = "ghp_${"HiddenBase64Secret123456"}";`).toString("base64url");
    const html = `<img src="data:image/png;base64,${png.toString("base64")}">`
      + `<script src="data:text/js;BASE64,${b64Secret}"></script>`;
    expect(() => assertNoPageSecrets([{ path: "index.html", data: enc(html) }])).toThrow(/base64-encoded/);

    expect(() => assertNoPageSecrets([
      { path: "index.html", data: enc('<div class="sk-button-primary-large-rounded-container">AKIA_SHORT</div>') },
      { path: "app.js", data: enc('const a = "my_cmt_12345678901234567890", b = "xAKIA1234567890ABCDEF";') },
      { path: "logo.png", data: enc(`sk-ant-${"InsideBinaryShouldBeSkipped123456"}`) },
    ])).not.toThrow();
    expect(scanTextForSecret("")).toBeNull();

    const t0 = performance.now();
    assertNoPageSecrets([{
      path: "stress.js",
      data: enc(`${"sk-".repeat(20_000)} ${"AKIA".repeat(20_000)} ${";base64,".repeat(5_000)}${"A".repeat(20_000)}`),
    }]);
    expect(performance.now() - t0).toBeLessThan(500);

    const dir = await mkdtemp(join(tmpdir(), "page-secret-"));
    roots.push(dir);
    await writeFile(join(dir, "index.html"), `<script>const t = "ghp_${"SecretInDir12345678901234"}";</script>`);
    await expect(preparePageDirectory(dir)).rejects.toThrow(/Page upload blocked/);
    await writeFile(join(dir, "index.html"), "<script>window.alook.kv.get('ok');</script>");
    expect(await preparePageDirectory(dir)).toMatchObject({ type: "page", files: 1 });
  });
});
