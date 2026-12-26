import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockIsTauri = vi.fn((..._args: unknown[]) => false);
const mockIsMobile = vi.fn((..._args: unknown[]) => false);
const mockResolveMode = vi.fn((..._args: unknown[]): string => "production");

vi.mock("@alook/shared/mode", () => ({
  resolveMode: (...args: unknown[]) => mockResolveMode(...args),
  cliCommand: vi.fn(() => "npx @alook/cli"),
  daemonCommand: vi.fn(() => "npx @alook/cli daemon start"),
  isTauri: (...args: unknown[]) => mockIsTauri(...args),
  isMobile: (...args: unknown[]) => mockIsMobile(...args),
}));

vi.mock("@alook/shared/constants", () => ({
  DEV_PORTS: { web: 3000, emailWorker: 8787, wsDo: 8789, queueWorker: 8790, api: 8791 },
  devWsDoPort: () => 8789,
}));

import { getAppMode } from "./utils";

describe("getAppMode", () => {
  let originalWindow: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveMode.mockReturnValue("production");
    originalWindow = (globalThis as any).window;
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
  });

  it("returns the resolved mode", () => {
    mockResolveMode.mockReturnValue("production");
    expect(getAppMode()).toBe("production");
  });

  it("returns desktop mode when Tauri globals are set", () => {
    (globalThis as any).window = { __TAURI__: {}, location: { hostname: "tauri.localhost" } };
    mockIsTauri.mockReturnValue(true);
    mockIsMobile.mockReturnValue(false);
    mockResolveMode.mockReturnValue("desktop");

    expect(getAppMode()).toBe("desktop");
    expect(mockResolveMode).toHaveBeenCalledWith(
      expect.objectContaining({ tauri: true, tauriPlatform: "desktop" }),
    );
  });

  it("returns mobile mode when Tauri + mobile globals are set", () => {
    (globalThis as any).window = { __TAURI__: {}, location: { hostname: "tauri.localhost" } };
    mockIsTauri.mockReturnValue(true);
    mockIsMobile.mockReturnValue(true);
    mockResolveMode.mockReturnValue("mobile");

    expect(getAppMode()).toBe("mobile");
    expect(mockResolveMode).toHaveBeenCalledWith(
      expect.objectContaining({ tauri: true, tauriPlatform: "mobile" }),
    );
  });
});
