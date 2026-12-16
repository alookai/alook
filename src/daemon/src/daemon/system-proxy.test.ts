import { describe, expect, it, vi } from "vitest";
import {
  applySystemProxyEnv,
  detectSystemProxy,
  hasExplicitProxyEnv,
  parseMacScutilProxy,
  parseWindowsRegProxy,
} from "./system-proxy.js";

describe("parseMacScutilProxy", () => {
  it("parses enabled HTTP/HTTPS proxies with http:// scheme and merges ExceptionsList", () => {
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
      NO_PROXY: "*.local,169.254/16,localhost,127.0.0.1",
    });
  });

  it("falls back to ALL_PROXY=socks5h:// when HTTP and HTTPS proxies are disabled", () => {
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
      NO_PROXY: "127.0.0.1,localhost",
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
      NO_PROXY: "127.0.0.1,localhost",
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
      NO_PROXY: "*.corp.local,10.*,127.0.0.1,localhost",
    });
  });

  it("parses per-scheme http/https strings and socks-only fallback", () => {
    const httpHttps = `
    ProxyEnable    REG_DWORD    1
    ProxyServer    REG_SZ    http=http://127.0.0.1:7890;https=[::1]:7891;socks=127.0.0.1:7892
`;
    expect(parseWindowsRegProxy(httpHttps)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://[::1]:7891",
      NO_PROXY: "127.0.0.1,localhost",
    });

    const socksOnly = `
    ProxyEnable    REG_DWORD    0x00000001
    ProxyServer    REG_SZ    socks=127.0.0.1:1080
`;
    expect(parseWindowsRegProxy(socksOnly)).toEqual({
      ALL_PROXY: "socks5h://127.0.0.1:1080",
      NO_PROXY: "127.0.0.1,localhost",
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
  });
});

describe("detectSystemProxy and env helpers", () => {
  it("invokes scutil on darwin, reg on win32, skips linux, and fails open on errors", async () => {
    const macExec = vi.fn().mockResolvedValue({
      stdout: "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890\n",
    });
    const macResult = await detectSystemProxy("darwin", { execCommand: macExec });
    expect(macExec).toHaveBeenCalledWith("scutil", ["--proxy"], expect.objectContaining({ timeout: 2_000 }));
    expect(macResult).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost",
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
      NO_PROXY: "127.0.0.1,localhost",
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

  it("detects explicit proxy env case-insensitively and preserves existing NO_PROXY", () => {
    expect(hasExplicitProxyEnv({ PATH: "/usr/bin" })).toBe(false);
    expect(hasExplicitProxyEnv({ http_proxy: "   " })).toBe(false);
    expect(hasExplicitProxyEnv({ https_proxy: "http://127.0.0.1:8080" })).toBe(true);
    expect(hasExplicitProxyEnv({ ALL_PROXY: "socks5h://127.0.0.1:1080" })).toBe(true);

    const env: NodeJS.ProcessEnv = {
      http_proxy: "",
      no_proxy: "corp.internal",
    };
    applySystemProxyEnv(env, {
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost",
      UNRELATED_KEY: "ignored",
    });
    expect(env).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      no_proxy: "corp.internal",
    });
  });
});
