import {
  ComputerError, type CaptureDisplayParams, type ComputerActionKind, type ComputerActionResult,
  type ComputerAppInfo, type ComputerCapabilities, type ComputerClipboardReadResult,
  type ComputerClipboardWriteResult, type ComputerDeliveryMode, type ComputerDisplayCaptureResult,
  type ComputerPermissionState, type ComputerPlatform, type ComputerSnapshot,
  type ComputerWindowInfo, type LaunchAppParams, type ListWindowsParams, type ObserveParams,
  type ReadClipboardParams, type WriteClipboardParams,
} from "../contract.js";
import { makeCapabilities } from "../providers/ndjson-provider.js";
import type { ComputerProvider, ComputerProviderActionMap } from "../providers/types.js";

export * from "../contract.js";
export { createComputerDriverWithProvider } from "../driver.js";
export type { CreateComputerDriverWithProviderOptions } from "../driver.js";
export type { ComputerProvider, ComputerProviderActionMap, ComputerProviderOptions } from "../providers/types.js";

export interface FakeProviderCall { readonly method: string; readonly params?: unknown }

export interface FakeComputerProviderConfig {
  platform?: ComputerPlatform;
  capabilities?: ComputerCapabilities;
  permissions?: ComputerPermissionState[];
  helperPath?: string;
  apps?: ComputerAppInfo[];
  windowsByApp?: Record<string, ComputerWindowInfo[]>;
  snapshots?: Record<string, ComputerSnapshot | ((params: ObserveParams, callIndex: number) => ComputerSnapshot)>;
  defaultDelivery?: ComputerDeliveryMode;
  onAction?: <K extends ComputerActionKind>(
    kind: K,
    params: ComputerProviderActionMap[K],
    currentSnapshot: ComputerSnapshot,
  ) => ComputerActionResult | Promise<ComputerActionResult>;
  onLaunchApp?: (params: LaunchAppParams) => ComputerAppInfo | Promise<ComputerAppInfo>;
  initialClipboard?: string;
  onReadClipboard?: (params?: ReadClipboardParams) => ComputerClipboardReadResult | Promise<ComputerClipboardReadResult>;
  onWriteClipboard?: (params: WriteClipboardParams) => ComputerClipboardWriteResult | Promise<ComputerClipboardWriteResult>;
  onCaptureDisplay?: (params?: CaptureDisplayParams) => ComputerDisplayCaptureResult | Promise<ComputerDisplayCaptureResult>;
}

export interface FakeComputerProvider extends ComputerProvider {
  readonly calls: FakeProviderCall[];
  readonly disposed: boolean;
  setSnapshot(appKey: string, snapshot: ComputerSnapshot): void;
}

export function fullCapabilities(platform: ComputerPlatform): ComputerCapabilities {
  return makeCapabilities(platform);
}

const DEFAULT_APP: ComputerAppInfo = { id: "app-notes", name: "Notes", pid: 4201, bundleId: "com.example.notes", active: true };
const DEFAULT_WINDOW: ComputerWindowInfo = {
  id: "win-1", index: 0, title: "Notes — Inbox", appPid: 4201,
  bounds: { x: 0, y: 0, width: 1000, height: 700 }, minimized: false, focused: true,
};
const DEFAULT_TREE = '0 Window "Notes — Inbox"\n\t1 Group "Toolbar"\n\t\t2 Button "New Note"\n\t\t3 TextField "Search" value=""';

export function createFakeComputerProvider(config: FakeComputerProviderConfig = {}): FakeComputerProvider {
  const platform = config.platform ?? "macos";
  const caps = config.capabilities ?? fullCapabilities(platform);
  const perms: ComputerPermissionState[] = config.permissions ?? [
    { id: "accessibility", granted: true, status: "granted" },
    { id: "screenshots", granted: true, status: "granted" },
  ];
  const apps = [...(config.apps ?? [DEFAULT_APP])];
  const windowsByApp: Record<string, ComputerWindowInfo[]> = config.windowsByApp ?? { notes: [DEFAULT_WINDOW] };

  const snapshotMap = new Map<string, ComputerSnapshot | ((params: ObserveParams, callIndex: number) => ComputerSnapshot)>();
  if (config.snapshots) {
    for (const [key, value] of Object.entries(config.snapshots)) snapshotMap.set(key.toLowerCase(), value);
  } else {
    snapshotMap.set("notes", { id: "snap-1", app: apps[0]!, window: windowsByApp.notes![0]!, treeText: DEFAULT_TREE, elementCount: 4 });
  }

  const calls: FakeProviderCall[] = [];
  let observeCounter = 0;
  let disposed = false;
  let clipboardText = config.initialClipboard ?? "";

  const resolveSnapshot = (params: ObserveParams): ComputerSnapshot => {
    const entry = snapshotMap.get(params.app.toLowerCase());
    if (!entry) throw new ComputerError("app_not_found", `Application "${params.app}" not found.`);
    const snap = typeof entry === "function" ? entry(params, ++observeCounter) : entry;
    return { ...snap, app: { ...snap.app }, window: { ...snap.window }, ...(snap.screenshot ? { screenshot: { ...snap.screenshot } } : {}) };
  };

  return {
    platform,
    get calls() { return calls; },
    get disposed() { return disposed; },
    setSnapshot(appKey, snapshot) { snapshotMap.set(appKey.toLowerCase(), snapshot); },
    capabilities() { calls.push({ method: "capabilities" }); return caps; },
    permissions() { calls.push({ method: "permissions" }); return Promise.resolve(perms.map((p) => ({ ...p }))); },
    helperPath() { return config.helperPath; },
    listApps() { calls.push({ method: "listApps" }); return Promise.resolve(apps.map((a) => ({ ...a }))); },
    async launchApp(params: LaunchAppParams) {
      calls.push({ method: "launchApp", params });
      if (config.onLaunchApp) return config.onLaunchApp(params);
      const existing = apps.find((a) => a.name.toLowerCase() === params.app.toLowerCase() || a.bundleId?.toLowerCase() === params.app.toLowerCase());
      if (existing) return { ...existing, active: params.activate ?? existing.active };
      const created: ComputerAppInfo = { id: `app-${params.app.toLowerCase()}`, name: params.app, pid: 5000 + apps.length, active: params.activate ?? true };
      apps.push(created);
      return { ...created };
    },
    listWindows(params: ListWindowsParams) {
      calls.push({ method: "listWindows", params });
      const windows = windowsByApp[params.app.toLowerCase()];
      return windows ? Promise.resolve(windows.map((w) => ({ ...w }))) : Promise.reject(new ComputerError("app_not_found", `Application "${params.app}" not found.`));
    },
    getAppState(params: ObserveParams) {
      calls.push({ method: "getAppState", params });
      const snap = resolveSnapshot(params);
      if (params.noScreenshot) {
        const { screenshot: _ignored, ...rest } = snap;
        return Promise.resolve(rest);
      }
      return Promise.resolve(snap);
    },
    async action<K extends ComputerActionKind>(kind: K, params: ComputerProviderActionMap[K]) {
      calls.push({ method: `action:${kind}`, params });
      const rawCurrent = resolveSnapshot({ app: params.app, windowId: params.windowId, windowIndex: params.windowIndex });
      const current = params.noScreenshot
        ? (() => {
            const { screenshot: _ignored, ...rest } = rawCurrent;
            return rest;
          })()
        : rawCurrent;
      if (config.onAction) return config.onAction(kind, params, current);
      const isWrite = kind === "setValue" || kind === "typeText";
      return {
        action: kind, effect: "confirmed", delivery: config.defaultDelivery ?? "background", route: "fake_ax",
        verified: true, ...(isWrite ? { committed: "committed" as const } : {}), snapshot: current,
      };
    },
    async readClipboard(params?: ReadClipboardParams) {
      calls.push({ method: "readClipboard", params });
      if (config.onReadClipboard) return config.onReadClipboard(params);
      const maxChars = params?.maxChars ?? 16_384;
      const truncated = clipboardText.length > maxChars;
      return {
        ok: true,
        text: truncated ? clipboardText.slice(0, maxChars) : clipboardText,
        length: clipboardText.length,
        truncated,
        empty: clipboardText.length === 0,
      };
    },
    async writeClipboard(params: WriteClipboardParams) {
      calls.push({ method: "writeClipboard", params });
      if (config.onWriteClipboard) return config.onWriteClipboard(params);
      clipboardText = params.text;
      return { ok: true, length: clipboardText.length };
    },
    async captureDisplay(params?: CaptureDisplayParams) {
      calls.push({ method: "captureDisplay", params });
      if (config.onCaptureDisplay) return config.onCaptureDisplay(params);
      const displayIndex = params?.displayIndex ?? 0;
      const format = params?.format ?? "png";
      return {
        ok: true,
        displays: [{ index: 0, id: "display-0", width: 1440, height: 900, scale: 2, isPrimary: true }],
        displayIndex,
        screenshot: {
          captureId: `display-${displayIndex}-1`,
          path: `/tmp/fake-display-${displayIndex}.${format === "jpeg" ? "jpg" : "png"}`,
          format,
          width: 1280,
          height: 800,
          scale: 0.889,
        },
      };
    },
    dispose() { calls.push({ method: "dispose" }); disposed = true; return Promise.resolve(); },
  };
}
