import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialBroker } from "./credential-broker.js";

const tmpRoots: string[] = [];

function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-broker-sec-"));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CredentialBroker private voucher directory hardening", () => {
  it("creates 0700 voucher dirs and 0600 random-suffixed token files", () => {
    const root = makeRoot();
    const voucherDir = path.join(root, "vouchers");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir });

    const reg1 = broker.mint("bot_1", "default", ["read"], "rk_1");
    const reg2 = broker.mint("bot_1", "default", ["read"], "rk_1");
    expect(reg1.voucherFile).not.toBe(reg2.voucherFile);
    expect(path.basename(reg1.voucherFile)).toMatch(/^default-[0-9a-f]{12}\.token$/);
    expect(fs.readFileSync(reg1.voucherFile, "utf8")).toBe(reg1.voucher);
    if (process.platform !== "win32") {
      expect(fs.statSync(voucherDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.dirname(reg1.voucherFile)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(reg1.voucherFile).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses a symlinked voucher directory on all platforms", () => {
    const root = makeRoot();
    const realTarget = path.join(root, "real-target");
    fs.mkdirSync(realTarget, { mode: 0o700 });
    const symlinkDir = path.join(root, "vouchers-link");
    fs.symlinkSync(realTarget, symlinkDir, "dir");

    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: symlinkDir });
    expect(() => broker.mint("bot_1", "default", ["read"], "rk_1")).toThrow(/refusing non-directory voucher path/i);
  });

  it("refuses a group/world-writable voucher directory on POSIX", () => {
    if (process.platform === "win32") return;
    const root = makeRoot();
    const sharedDir = path.join(root, "shared-vouchers");
    fs.mkdirSync(sharedDir, { mode: 0o777 });
    fs.chmodSync(sharedDir, 0o777);

    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: sharedDir });
    expect(() => broker.mint("bot_1", "default", ["read"], "rk_1")).toThrow(/group\/world-writable/i);
  });

  it("defaults voucherDir outside os.tmpdir()", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9" });
    const dir = (broker as unknown as { voucherDir: string }).voucherDir;
    expect(path.dirname(dir)).not.toBe(path.resolve(os.tmpdir()));
    expect(dir).not.toBe(path.join(os.tmpdir(), "agent-vouchers"));
  });

  it("rejects dot-segment traversal and empty identifiers in mint/mintClone/mintWorkThread", () => {
    const root = makeRoot();
    const voucherDir = path.join(root, "vouchers");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir });

    for (const bad of ["", ".", "..", "..."]) {
      expect(() => broker.mint(bad, "launch_1", ["read"], "rk_1"), `agentId=${bad}`).toThrow(/invalid identifier segment/i);
      expect(() => broker.mint("bot_1", bad, ["read"], "rk_1"), `launchId=${bad}`).toThrow(/invalid identifier segment/i);
      expect(() => broker.mintClone("bot_1", bad, "rk_1"), `cloneHandle=${bad}`).toThrow(/invalid identifier segment/i);
      expect(() => broker.mintWorkThread(bad, "cmk_1"), `channelId=${bad}`).toThrow(/invalid identifier segment/i);
    }
  });
});
