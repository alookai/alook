import { describe, expect, it } from "vitest";
import { consumeEnvVarCaseInsensitive, readPathEnv, sanitizeChildEnv } from "./child-env";

describe("sanitizeChildEnv", () => {
  it("strips Alook secret env vars and npm_config_package case-insensitively without mutating input", () => {
    const source: NodeJS.ProcessEnv = {
      ALOOK_MACHINE_KEY: "cmk_upper", alook_machine_key: "cmt_lower",
      ALOOK_ACCESS_CODE: "access_secret", alook_access_code: "access_lower",
      ALOOK_PROXY_TOKEN: "voucher_raw", ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher.token",
      alook_proxy_token_extra: "voucher_extra", ALOOK_PROXY_CONFIG: "/tmp/proxy-config.json",
      alook_proxy_config: "/tmp/proxy-config-lower.json", ALOOK_LOCAL_BRIDGE_TOKEN_PATH: "/tmp/bridge.token",
      alook_local_bridge_token: "bridge_raw", ALOOK_PAGE_SERVICE_KEY: "page_service_secret",
      ALOOK_DESKTOP_NATIVE_REBIND_SECRET: "rebind_secret_123456789012345678901234567890",
      alook_desktop_native_rebind_secret: "rebind_secret_lower",
      npm_config_package: "@alook/daemon@latest", NPM_CONFIG_PACKAGE: "@alook/daemon@0.1.60",
      PATH: "/custom/bin", HOME: "/home/dev", ALOOK_DATA_DIR: "/home/dev/.alook",
      ALOOK_CLI: "/usr/local/bin/alook", ALOOK_SERVER_URL: "https://alook.ai",
      ALOOK_PROXY_URL: "http://127.0.0.1:9000", npm_config_registry: "https://registry.example.test",
      NODE_AUTH_TOKEN: "fixture-token",
    };
    expect(sanitizeChildEnv(source)).toEqual({
      PATH: "/custom/bin", HOME: "/home/dev", ALOOK_DATA_DIR: "/home/dev/.alook",
      ALOOK_CLI: "/usr/local/bin/alook", ALOOK_SERVER_URL: "https://alook.ai",
      ALOOK_PROXY_URL: "http://127.0.0.1:9000", npm_config_registry: "https://registry.example.test",
      NODE_AUTH_TOKEN: "fixture-token",
    });
    expect(source.ALOOK_MACHINE_KEY).toBe("cmk_upper");
    expect(source.npm_config_package).toBe("@alook/daemon@latest");
  });

  it("applies explicit overrides and deletes case-insensitive matches for undefined overrides", () => {
    expect(sanitizeChildEnv(
      { PATH: "/usr/bin", alook_machine_key: "stale", node_env: "production", agy_cli_disable_auto_update: "true" },
      { ALOOK_MACHINE_KEY: "cmt_explicit", NODE_ENV: "development", AGY_CLI_DISABLE_AUTO_UPDATE: undefined },
    )).toEqual({ PATH: "/usr/bin", ALOOK_MACHINE_KEY: "cmt_explicit", NODE_ENV: "development" });
  });
});

describe("consumeEnvVarCaseInsensitive", () => {
  it("reads the first non-empty trimmed value and deletes all case variants", () => {
    const env: NodeJS.ProcessEnv = { alook_machine_key: "  cmt_win_lower  ", ALOOK_MACHINE_KEY: "cmt_upper", KEEP: "ok" };
    expect(consumeEnvVarCaseInsensitive("ALOOK_MACHINE_KEY", env)).toBe("cmt_win_lower");
    expect(env).toEqual({ KEEP: "ok" });
  });
});

describe("readPathEnv", () => {
  it("reads PATH case-insensitively including Windows Path, empty-string shadowing, and null-prototype objects", () => {
    expect(readPathEnv({ PATH: "/usr/bin" })).toBe("/usr/bin");
    expect(readPathEnv({ Path: "C:\\Windows\\System32" })).toBe("C:\\Windows\\System32");
    expect(readPathEnv({ PATH: "", Path: "C:\\Windows\\System32" })).toBe("C:\\Windows\\System32");
    expect(readPathEnv({ PATH: "" })).toBe("");
    expect(readPathEnv({ PATH: undefined, Path: "C:\\Tools" })).toBe("C:\\Tools");
    expect(readPathEnv({ path: "/opt/bin" })).toBe("/opt/bin");
    expect(readPathEnv({})).toBeUndefined();
    const nullProto = Object.create(null) as Record<string, string | undefined>;
    nullProto.Path = "C:\\Windows";
    expect(readPathEnv(nullProto)).toBe("C:\\Windows");
  });
});
