export const LOCAL_SCRIPT_DEFAULT_TIMEOUT_MS = 30_000;
export const LOCAL_SCRIPT_MAX_TIMEOUT_MS = 90_000;
export const REMOTE_SCRIPT_DEFAULT_TIMEOUT_MS = 20_000;
export const REMOTE_SCRIPT_MAX_TIMEOUT_MS = 25_000;
export const SCRIPT_MAX_CODE_BYTES = 128 * 1024;
export const SCRIPT_MAX_OPS = 60;
export const SCRIPT_MAX_SLEEPS = 32;
export const SCRIPT_MAX_ARG_BYTES = 320 * 1024;
export const SCRIPT_MAX_RESULT_BYTES = 256 * 1024;
export const SCRIPT_MAX_SCREENSHOTS = 2;
export const SCRIPT_MAX_RESULT_DEPTH = 20;
export const SCRIPT_MAX_ERROR_DETAILS_BYTES = 32 * 1024;
export const SCRIPT_MAX_ERROR_MESSAGE_CHARS = 4_096;
export const SCRIPT_MAX_ERROR_HINT_CHARS = 1_024;
export const SCRIPT_MAX_LOGS = 64;
export const SCRIPT_MAX_LOG_BYTES = 16 * 1024;

export function describeComputerCodeActSchema(): {
  version: 2;
  limits: {
    localMaxTimeoutMs: number;
    remoteMaxTimeoutMs: number;
    maxOpsPerRun: number;
    maxResultBytes: number;
    maxReturnedScreenshots: number;
  };
  dts: string;
} {
  const dts = [
    "// Run async JS: alook computer run [--machine <cm_id>] [--timeout <ms>] (--stdin | --code <js>)",
    "// Binary <=25MiB: alook computer pull <remote> <local> | push <local> <remote>",
    "type App = { app: string; windowId?: string; windowIndex?: number };",
    "type Act = App & { restoreWindow?: boolean; fullTree?: boolean; noScreenshot?: boolean; settleMs?: number };",
    "type El = { elementToken?: string; elementIndex?: number; snapshotId?: string };",
    "// captureId maps screenshot px -> screen coords; pass coordSpace:'screen' to bypass",
    "type XY = { x?: number; y?: number; captureId?: string; coordSpace?: 'screenshot' | 'screen' };",
    "type Ax = 'press' | 'showMenu' | 'confirm' | 'increment' | 'decrement' | 'pick' | 'cancel' | 'scrollToVisible';",
    "type Match = { index: number; token: string; role: string; raw: string; disabled: boolean };",
    "type Shot = { captureId?: string; path?: string; width?: number; height?: number; scale?: number };",
    "type Snap = { id: string; app: any; window: any; treeText?: string; treeDiff?: string;",
    "  elementCount: number; screenshot?: Shot };",
    "type Res = { action: string; effect: string; delivery: string; committed?: string;",
    "  verified?: boolean; snapshot: Snap };",
    "declare const c: {",
    "  // GUI (auto AXScrollToVisible + semantic AX first; errors include details.trace & details.latestSnapshot)",
    "  status(): Promise<any>; capabilities(): Promise<any>;",
    "  permissions(): Promise<any[]>; listApps(): Promise<any[]>;",
    "  launchApp(p: string | { app: string; activate?: boolean }): Promise<any>;",
    "  listWindows(p: string | { app: string }): Promise<any[]>;",
    "  observe(p: string | (Act & { query?: string; maxElements?: number; elementIndex?: number;",
    "    textOnly?: boolean; screenshotScale?: number; screenshotMaxEdge?: number;",
    "    screenshotFormat?: 'png' | 'jpeg'; annotate?: boolean })): Promise<Snap>;",
    "  wait(p: App & { text?: string; enabled?: number | string; windowTitle?: string;",
    "    timeoutMs?: number; pollIntervalMs?: number; stableSamples?: number }",
    "  ): Promise<{ matched: true; elapsedMs: number; snapshot: Snap }>;",
    "  captureDisplay(p?: { displayIndex?: number; format?: 'png' | 'jpeg';",
    "    maxEdge?: number; scale?: number }): Promise<any>;",
    "  click(p: Act & El & XY & { button?: 'left' | 'right' | 'middle'; clicks?: number; axAction?: Ax }): Promise<Res>;",
    "  setValue(p: Act & El & { value: string }): Promise<Res>;",
    "  typeText(p: Act & El & { text: string }): Promise<Res>;",
    "  key(p: Act & { key: string; allowSystemShortcut?: boolean }): Promise<Res>; // trace op: pressKey | hotkey",
    "  scroll(p: Act & El & XY & { direction: 'up' | 'down' | 'left' | 'right'; amount?: number }): Promise<Res>;",
    "  hover(p: Act & El & XY & { waitMs?: number }): Promise<Res>;",
    "  drag(p: Act & { fromElementToken?: string; fromX?: number; fromY?: number; toElementToken?: string;",
    "    toX?: number; toY?: number; captureId?: string; coordSpace?: 'screenshot' | 'screen';",
    "    button?: 'left' | 'right'; steps?: number; durationMs?: number }): Promise<Res>;",
    "  windowAction(p: Act & { action: 'move' | 'resize' | 'minimize' | 'maximize' | 'restore' | 'close';",
    "    x?: number; y?: number; width?: number; height?: number; allowClose?: boolean }): Promise<Res>;",
    "  readClipboard(p?: { maxChars?: number }): Promise<{ ok: true; text: string; length: number;",
    "    truncated: boolean; empty: boolean }>;",
    "  writeClipboard(p: string | { text: string }): Promise<{ ok: true; length: number }>;",
    "  // Host (target machine)",
    "  hostInfo(): Promise<any>;",
    "  shell(p: string | { command: string; cwd?: string; timeoutMs?: number; maxOutputBytes?: number }): Promise<any>;",
    "  readFile(p: string | { path: string; offsetBytes?: number; maxBytes?: number }): Promise<any>;",
    "  writeFile(p: { path: string; content: string; mkdirp?: boolean }): Promise<any>;",
    "  listDir(p?: string | { path?: string; maxEntries?: number }): Promise<any>;",
    "  stat(p: string | { path: string }): Promise<any>;",
    "  // Helpers (pure JS)",
    "  find(s: Snap | string, q: string | { role?: string; text?: string; enabled?: boolean }): Match | null;",
    "  findAll(s: Snap | string, q: string | { role?: string; text?: string; enabled?: boolean }): Match[];",
    "  sleep(ms: number): Promise<void>;",
    "};",
  ].join("\n");

  return {
    version: 2,
    limits: {
      localMaxTimeoutMs: LOCAL_SCRIPT_MAX_TIMEOUT_MS,
      remoteMaxTimeoutMs: REMOTE_SCRIPT_MAX_TIMEOUT_MS,
      maxOpsPerRun: SCRIPT_MAX_OPS,
      maxResultBytes: SCRIPT_MAX_RESULT_BYTES,
      maxReturnedScreenshots: SCRIPT_MAX_SCREENSHOTS,
    },
    dts,
  };
}
