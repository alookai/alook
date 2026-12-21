import {
  ComputerError,
  type ComputerActionKind,
  type ComputerActionResult,
  type ComputerAppInfo,
  type ComputerCapabilities,
  type ComputerDeliveryMode,
  type ComputerPermissionState,
  type ComputerPlatform,
  type ComputerSnapshot,
  type ComputerWindowInfo,
  type LaunchAppParams,
  type ListWindowsParams,
  type ObserveParams,
} from "../contract.js";
import type { ComputerProvider, ComputerProviderActionMap } from "../providers/types.js";

export * from "../public-contract.js";
export { createComputerDriverWithProvider } from "../driver.js";
export type { CreateComputerDriverWithProviderOptions } from "../driver.js";
export type { ComputerProvider, ComputerProviderActionMap, ComputerProviderOptions } from "../providers/types.js";

export interface FakeProviderCall {
  readonly method: string;
  readonly params?: unknown;
}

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
}

export interface FakeComputerProvider extends ComputerProvider {
  readonly calls: FakeProviderCall[];
  readonly disposed: boolean;
  setSnapshot(appKey: string, snapshot: ComputerSnapshot): void;
}

export function fullCapabilities(platform: ComputerPlatform): ComputerCapabilities {
  return {
    platform,
    actions: {
      click: true,
      setValue: true,
      typeText: true,
      typeTextElement: true,
      pressKey: true,
      hotkey: true,
      scroll: true,
      launchApp: true,
      secondaryAction: true,
    },
    observation: {
      accessibilityTree: true,
      treeDiff: true,
      screenshots: true,
      disabledState: true,
    },
    background: {
      semanticActions: true,
      pointer: false,
      keyboard: false,
    },
  };
}

export function createFakeComputerProvider(config: FakeComputerProviderConfig = {}): FakeComputerProvider {
  const platform = config.platform ?? "macos";
  const caps = config.capabilities ?? fullCapabilities(platform);
  const perms: ComputerPermissionState[] = config.permissions ?? [
    { id: "accessibility", granted: true, status: "granted" },
    { id: "screenshots", granted: true, status: "granted" },
  ];
  const apps: ComputerAppInfo[] = config.apps ?? [
    { id: "app-notes", name: "Notes", pid: 4201, bundleId: "com.example.notes", active: true },
  ];
  const windowsByApp: Record<string, ComputerWindowInfo[]> = config.windowsByApp ?? {
    notes: [
      {
        id: "win-1",
        index: 0,
        title: "Notes — Inbox",
        appPid: 4201,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        minimized: false,
        focused: true,
      },
    ],
  };

  const snapshotMap = new Map<
    string,
    ComputerSnapshot | ((params: ObserveParams, callIndex: number) => ComputerSnapshot)
  >();
  if (config.snapshots) {
    for (const [key, value] of Object.entries(config.snapshots)) {
      snapshotMap.set(key.toLowerCase(), value);
    }
  } else {
    snapshotMap.set("notes", {
      id: "snap-1",
      app: apps[0]!,
      window: windowsByApp.notes![0]!,
      treeText: [
        '0 Window "Notes — Inbox"',
        '\t1 Group "Toolbar"',
        '\t\t2 Button "New Note"',
        '\t\t3 TextField "Search" value=""',
      ].join("\n"),
      elementCount: 4,
    });
  }

  const calls: FakeProviderCall[] = [];
  let observeCounter = 0;
  let disposed = false;

  const resolveSnapshot = (params: ObserveParams): ComputerSnapshot => {
    const entry = snapshotMap.get(params.app.toLowerCase());
    if (!entry) {
      throw new ComputerError("app_not_found", `Application "${params.app}" not found.`);
    }
    observeCounter += 1;
    const snap = typeof entry === "function" ? entry(params, observeCounter) : entry;
    return {
      ...snap,
      app: { ...snap.app },
      window: { ...snap.window },
      ...(snap.screenshot ? { screenshot: { ...snap.screenshot } } : {}),
    };
  };

  return {
    platform,
    get calls() {
      return calls;
    },
    get disposed() {
      return disposed;
    },
    setSnapshot(appKey: string, snapshot: ComputerSnapshot) {
      snapshotMap.set(appKey.toLowerCase(), snapshot);
    },
    capabilities() {
      calls.push({ method: "capabilities" });
      return caps;
    },
    permissions() {
      calls.push({ method: "permissions" });
      return Promise.resolve(perms.map((p) => ({ ...p })));
    },
    helperPath() {
      return config.helperPath;
    },
    listApps() {
      calls.push({ method: "listApps" });
      return Promise.resolve(apps.map((a) => ({ ...a })));
    },
    async launchApp(params: LaunchAppParams) {
      calls.push({ method: "launchApp", params });
      if (config.onLaunchApp) return config.onLaunchApp(params);
      const existing = apps.find(
        (a) => a.name.toLowerCase() === params.app.toLowerCase() || a.bundleId?.toLowerCase() === params.app.toLowerCase(),
      );
      if (existing) return { ...existing, active: params.activate ?? existing.active };
      const created: ComputerAppInfo = {
        id: `app-${params.app.toLowerCase()}`,
        name: params.app,
        pid: 5000 + apps.length,
        active: params.activate ?? true,
      };
      apps.push(created);
      return { ...created };
    },
    listWindows(params: ListWindowsParams) {
      calls.push({ method: "listWindows", params });
      const windows = windowsByApp[params.app.toLowerCase()];
      if (!windows) {
        return Promise.reject(new ComputerError("app_not_found", `Application "${params.app}" not found.`));
      }
      return Promise.resolve(windows.map((w) => ({ ...w })));
    },
    getAppState(params: ObserveParams) {
      calls.push({ method: "getAppState", params });
      return Promise.resolve(resolveSnapshot(params));
    },
    async action<K extends ComputerActionKind>(kind: K, params: ComputerProviderActionMap[K]) {
      calls.push({ method: `action:${kind}`, params });
      const current = resolveSnapshot({ app: params.app, windowId: params.windowId, windowIndex: params.windowIndex });
      if (config.onAction) {
        return config.onAction(kind, params, current);
      }
      const isWriteAction = kind === "setValue" || kind === "typeText";
      return {
        action: kind,
        effect: "confirmed",
        delivery: config.defaultDelivery ?? "background",
        route: "fake_ax",
        verified: true,
        ...(isWriteAction ? { committed: "committed" as const } : {}),
        snapshot: current,
      };
    },
    dispose() {
      calls.push({ method: "dispose" });
      disposed = true;
      return Promise.resolve();
    },
  };
}
