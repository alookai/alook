import { describe, expect, it, vi } from "vitest";
import {
  applySystemProxyEnv,
  detectSystemProxy,
  hasExplicitProxyEnv,
  injectSystemProxyEnv,
  mergeNoProxyEnv,
  parseMacScutilProxy,
  parseWindowsRegProxy,
} from "./system-proxy.js";

describe("parseMacScutilProxy", () => {
  it("parses enabled HTTP/HTTPS proxies with http:// scheme and merges ExceptionsList with ::1", () => {
    const sample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : <local>
    3 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : proxy.corp.local
  SOCKSEnable : 1
  SOCKSPort : 7892
  SOCKSProxy : 127.0.0.1
}
`;
    expect(parseMacScutilProxy(sample)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://proxy.corp.local:7891",
      NO_PROXY: "*.local,169.254/16,localhost,127.0.0.1,::1",
    });
  });

  it("falls back to ALL_PROXY=socks5h:// only when HTTP and HTTPS proxies are disabled", () => {
    const sample = `
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
`;
    expect(parseMacScutilProxy(sample)).toEqual({
      ALL_PROXY: "socks5h://127.0.0.1:1080",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
  });

  it("wraps valid IPv6 proxy hosts in brackets and ignores nested unrelated blocks", () => {
    const sample = `
<dictionary> {
  Scoped : <dictionary> {
    HTTPEnable : 1
    HTTPProxy : 10.0.0.1
    HTTPPort : 9999
  }
  HTTPSEnable : 1
  HTTPSProxy : ::1
  HTTPSPort : 8080
}
`;
    expect(parseMacScutilProxy(sample)).toEqual({
      HTTPS_PROXY: "http://[::1]:8080",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
  });

  it("fails closed to empty object on malformed hosts, invalid ports, or disabled proxies", () => {
    expect(parseMacScutilProxy("<dictionary> {\n HTTPEnable : 0\n HTTPSEnable : 0\n SOCKSEnable : 0\n}")).toEqual({});
    expect(
      parseMacScutilProxy("HTTPEnable : 1\nHTTPProxy : user:pass@evil.com\nHTTPPort : 8080\n"),
    ).toEqual({});
    expect(
      parseMacScutilProxy("HTTPEnable : 1\nHTTPProxy : evil.com/path\nHTTPPort : 8080\n"),
    ).toEqual({});
    expect(
      parseMacScutilProxy("HTTPEnable : 1\nHTTPProxy : evil.com:9999\nHTTPPort : 8080\n"),
    ).toEqual({});
    expect(
      parseMacScutilProxy("HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 65536\n"),
    ).toEqual({});
    expect(
      parseMacScutilProxy("HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 0\n"),
    ).toEqual({});
  });
});

describe("parseWindowsRegProxy", () => {
  it("parses single host:port ProxyServer and ProxyOverride when ProxyEnable is 0x1", () => {
    const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    *.corp.local;10.*;<local>;127.0.0.1
`;
    expect(parseWindowsRegProxy(sample)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "*.corp.local,10.*,127.0.0.1,localhost,::1",
    });
  });

  it("parses per-scheme http/https strings, socks-only fallback, bare socks5://, trailing slash, and https=https://", () => {
    const httpHttps = `
    ProxyEnable    REG_DWORD    1
    ProxyServer    REG_SZ    http=http://127.0.0.1:7890;https=[::1]:7891;socks=127.0.0.1:7892
`;
    expect(parseWindowsRegProxy(httpHttps)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://[::1]:7891",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    const socksOnly = `
    ProxyEnable    REG_DWORD    0x00000001
    ProxyServer    REG_SZ    socks=127.0.0.1:1080
`;
    expect(parseWindowsRegProxy(socksOnly)).toEqual({
      ALL_PROXY: "socks5h://127.0.0.1:1080",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    const bareSocks5 = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks5://127.0.0.1:1080/
`;
    expect(parseWindowsRegProxy(bareSocks5)).toEqual({
      ALL_PROXY: "socks5h://127.0.0.1:1080",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    const trailingSlashBare = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http://127.0.0.1:7890/
`;
    expect(parseWindowsRegProxy(trailingSlashBare)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    const explicitTlsHttps = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=http://127.0.0.1:7890/;https=https://proxy.corp.local:8443/
`;
    expect(parseWindowsRegProxy(explicitTlsHttps)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "https://proxy.corp.local:8443",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
  });

  it("returns empty object when disabled, missing ProxyServer, or malformed", () => {
    expect(
      parseWindowsRegProxy("    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7890\n"),
    ).toEqual({});
    expect(parseWindowsRegProxy("    ProxyEnable    REG_DWORD    0x1\n")).toEqual({});
    expect(
      parseWindowsRegProxy("    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    javascript://127.0.0.1:80\n"),
    ).toEqual({});
    expect(
      parseWindowsRegProxy("    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    user:pass@proxy:8080\n"),
    ).toEqual({});
    expect(
      parseWindowsRegProxy("    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    http://127.0.0.1:7890/evil\n"),
    ).toEqual({});
  });
});

describe("detectSystemProxy and env helpers", () => {
  it("invokes /usr/sbin/scutil on darwin, reg on win32, skips linux, and fails open on errors", async () => {
    const macExec = vi.fn().mockResolvedValue({
      stdout: "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890\n",
    });
    const macResult = await detectSystemProxy("darwin", { execCommand: macExec });
    expect(macExec).toHaveBeenCalledWith("/usr/sbin/scutil", ["--proxy"], expect.objectContaining({ timeout: 2_000 }));
    expect(macResult).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    const winExec = vi.fn().mockResolvedValue({
      stdout: "    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:7890\n",
    });
    const winResult = await detectSystemProxy("win32", { execCommand: winExec });
    expect(winExec).toHaveBeenCalledWith(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      expect.objectContaining({ timeout: 2_000, windowsHide: true }),
    );
    expect(winResult).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    const linuxExec = vi.fn();
    expect(await detectSystemProxy("linux", { execCommand: linuxExec })).toEqual({});
    expect(linuxExec).not.toHaveBeenCalled();

    const failExec = vi.fn().mockRejectedValue(new Error("timeout"));
    expect(await detectSystemProxy("darwin", { execCommand: failExec })).toEqual({});

    const aborted = new AbortController();
    aborted.abort();
    const skipExec = vi.fn();
    expect(await detectSystemProxy("darwin", { signal: aborted.signal, execCommand: skipExec })).toEqual({});
    expect(skipExec).not.toHaveBeenCalled();
  });

  it("sets lowercase proxy env alongside uppercase on POSIX, uppercase only on win32, and preserves existing NO_PROXY", () => {
    expect(hasExplicitProxyEnv({ PATH: "/usr/bin" })).toBe(false);
    expect(hasExplicitProxyEnv({ http_proxy: "   " })).toBe(false);
    expect(hasExplicitProxyEnv({ https_proxy: "http://127.0.0.1:8080" })).toBe(true);
    expect(hasExplicitProxyEnv({ ALL_PROXY: "socks5h://127.0.0.1:1080" })).toBe(true);

    const posixEnv: NodeJS.ProcessEnv = {
      http_proxy: "",
      no_proxy: "corp.internal",
    };
    applySystemProxyEnv(
      posixEnv,
      {
        HTTP_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "127.0.0.1,localhost,::1",
        UNRELATED_KEY: "ignored",
      },
      "darwin",
    );
    expect(posixEnv).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      no_proxy: "corp.internal",
    });

    const winEnv: NodeJS.ProcessEnv = { http_proxy: "", no_proxy: "corp.internal" };
    applySystemProxyEnv(
      winEnv,
      { HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "127.0.0.1,localhost,::1" },
      "win32",
    );
    expect(winEnv).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      no_proxy: "corp.internal",
    });
  });

  it("coalesces in-flight detectSystemProxy probes with a 10s TTL cache, merges NO_PROXY, and scopes SOCKS mirroring to opt-in callers", async () => {
    let clock = 100_000;
    let release!: (v: { stdout: string }) => void;
    const execCommand = vi.fn()
      .mockImplementationOnce(() => new Promise<{ stdout: string }>((r) => { release = r; }))
      .mockResolvedValueOnce({ stdout: "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 9090\n" });

    const p1 = detectSystemProxy("darwin", { execCommand, useCache: true, now: () => clock });
    const p2 = detectSystemProxy("darwin", { execCommand, useCache: true, now: () => clock });
    expect(execCommand).toHaveBeenCalledTimes(1);
    release({ stdout: "SOCKSEnable : 1\nSOCKSProxy : 127.0.0.1\nSOCKSPort : 1080\n" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ALL_PROXY: "socks5h://127.0.0.1:1080", NO_PROXY: "127.0.0.1,localhost,::1" });
    expect(r2).toEqual(r1);

    // Within TTL hits cache without re-spawning scutil
    clock += 5_000;
    expect(await detectSystemProxy("darwin", { execCommand, useCache: true, now: () => clock })).toEqual(r1);
    expect(execCommand).toHaveBeenCalledTimes(1);

    // Past 10s TTL refreshes
    clock += 6_000;
    expect(await detectSystemProxy("darwin", { execCommand, useCache: true, now: () => clock })).toEqual({
      HTTP_PROXY: "http://127.0.0.1:9090",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
    expect(execCommand).toHaveBeenCalledTimes(2);

    // injectSystemProxyEnv keeps SOCKS-only as ALL_PROXY by default, and mirrors to HTTP/HTTPS only when mirrorSocksToHttp: true
    const detectSocks = async () => ({ ALL_PROXY: "socks5h://127.0.0.1:1080", NO_PROXY: "*.corp.local,127.0.0.1,localhost,::1" });
    const nodeEnv: NodeJS.ProcessEnv = {};
    expect(await injectSystemProxyEnv(nodeEnv, "darwin", { detect: detectSocks })).toEqual(["ALL_PROXY", "NO_PROXY"]);
    expect(nodeEnv.HTTP_PROXY).toBeUndefined();
    expect(nodeEnv.HTTPS_PROXY).toBeUndefined();
    expect(nodeEnv.ALL_PROXY).toBe("socks5h://127.0.0.1:1080");

    const agyEnv: NodeJS.ProcessEnv = {};
    expect(await injectSystemProxyEnv(agyEnv, "darwin", { detect: detectSocks, mirrorSocksToHttp: true }))
      .toEqual(["ALL_PROXY", "NO_PROXY", "HTTP_PROXY", "HTTPS_PROXY"]);
    expect(agyEnv.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1080");
    expect(agyEnv.https_proxy).toBe("socks5h://127.0.0.1:1080");

    // Pre-existing ALL_PROXY in env also mirrors when mirrorSocksToHttp: true (and never when false)
    const preExistingAgy: NodeJS.ProcessEnv = { ALL_PROXY: "socks5h://127.0.0.1:1081" };
    expect(await injectSystemProxyEnv(preExistingAgy, "darwin", { mirrorSocksToHttp: true })).toEqual(["HTTP_PROXY", "HTTPS_PROXY"]);
    expect(preExistingAgy.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1081");
    const preExistingNode: NodeJS.ProcessEnv = { ALL_PROXY: "socks5h://127.0.0.1:1081" };
    expect(await injectSystemProxyEnv(preExistingNode, "darwin")).toEqual([]);
    expect(preExistingNode.HTTPS_PROXY).toBeUndefined();

    // Detect failure returns []
    expect(await injectSystemProxyEnv({}, "darwin", { detect: async () => { throw new Error("boom"); } })).toEqual([]);

    // mergeNoProxyEnv merges deduplicated OS + process lists with loopback entries
    expect(mergeNoProxyEnv("*.corp.local,localhost", "10.0.0.0/8,<local>,*.CORP.LOCAL"))
      .toBe("*.corp.local,localhost,10.0.0.0/8,127.0.0.1,::1");
  });
});
