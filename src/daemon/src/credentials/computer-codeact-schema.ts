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
    "// Run: alook computer run [--machine <cm_id>] [--timeout <ms>] (--stdin | --code <js>)",
    "// Files <=25MiB: alook computer pull <remote> <local> | push <local> <remote>",
    "// Rules: 1) Chain observe+c.find()+elementToken; return concise data (captureId maps shot x,y).",
    "// 2) Background-first; ask owner before foregrounding/sensitive ops; never bypass auth/password/PII/read-only.",
    "// 3) On error/timeout, check details.trace (committed/unproven) before retrying any write.",
    "type App = { app: string; windowId?: string; windowIndex?: number };",
    "type Act = App & { restoreWindow?: boolean; fullTree?: boolean; screenshot?: boolean; settleMs?: number };",
    "type El = { elementToken?: string; elementIndex?: number; snapshotId?: string };",
    "type XY = { x?: number; y?: number; captureId?: string; coordSpace?: 'screenshot' | 'screen' };",
    "type Fmt = 'png' | 'jpeg'; type Btn = 'left' | 'right' | 'middle'; type Flags = Record<string, boolean>;",
    "type Ax = 'press' | 'showMenu' | 'confirm' | 'increment' | 'decrement' | 'pick' | 'cancel' | 'scrollToVisible';",
    "type Perm = { id: string; granted: boolean; status: string; hint?: string };",
    "type AppInfo = { id: string; name: string; pid: number; bundleId?: string; active?: boolean };",
    "type WinInfo = { id: string; index: number; title: string; appPid: number; minimized?: boolean; focused?: boolean };",
    "type Match = { index: number; token: string; role: string; raw: string; disabled: boolean };",
    "type FindQ = string | { role?: string; text?: string; enabled?: boolean };",
    "type Shot = { captureId?: string; path?: string; format?: Fmt; width?: number; height?: number; scale?: number };",
    "type Snap = { id: string; app: AppInfo; window: WinInfo; treeText?: string; treeDiff?: string;",
    "  elementCount: number; truncated?: boolean; screenshot?: Shot };",
    "type Res = { action: string; effect: string; delivery: string; committed?: string; verified?: boolean; snapshot: Snap };",
    "type P<T> = Promise<T>;",
    "declare const c: {",
    "  // GUI (only observe/captureDisplay shoot by default; actions skip shot unless screenshot:true; errors have details.trace)",
    "  status(): P<{ platform: string; available: boolean; permissions: Perm[] }>; // driver & perms",
    "  capabilities(): P<{ platform: string; actions: Flags; background: Flags }>; // action/bg caps",
    "  permissions(): P<Perm[]>; // OS permissions",
    "  listApps(): P<AppInfo[]>; // running GUI apps",
    "  launchApp(p: string | { app: string; activate?: boolean }): P<AppInfo>; // launch app",
    "  listWindows(p: string | { app: string }): P<WinInfo[]>; // app windows",
    "  // observe: AX tree (treeText/treeDiff) + screenshot (noScreenshot/textOnly skips shot)",
    "  observe(p: string | (App & { restoreWindow?: boolean; fullTree?: boolean; noScreenshot?: boolean; textOnly?: boolean;",
    "    query?: string; maxElements?: number; elementIndex?: number; screenshotScale?: number;",
    "    screenshotMaxEdge?: number; screenshotFormat?: Fmt; annotate?: boolean })): P<Snap>;",
    "  // wait: poll until text/enabled/windowTitle matches",
    "  wait(p: App & { text?: string; enabled?: number | string; windowTitle?: string; timeoutMs?: number;",
    "    pollIntervalMs?: number; stableSamples?: number }): P<{ matched: true; elapsedMs: number; snapshot: Snap }>;",
    "  // captureDisplay: full-display screenshot & displays",
    "  captureDisplay(p?: { displayIndex?: number; format?: Fmt; maxEdge?: number; scale?: number }): P<{ ok: true;",
    "    displayIndex: number; screenshot: Shot & { path: string };",
    "    displays: { index: number; width: number; height: number; scale: number; isPrimary: boolean }[] }>;",
    "  click(p: Act & El & XY & { button?: Btn; clicks?: number; axAction?: Ax }): P<Res>; // AX or x,y",
    "  setValue(p: Act & El & { value: string }): P<Res>; // bg AX set",
    "  typeText(p: Act & El & { text: string }): P<Res>; // type text",
    "  key(p: Act & { key: string; allowSystemShortcut?: boolean }): P<Res>; // key or 'cmd+s'",
    "  scroll(p: Act & El & XY & { direction: 'up' | 'down' | 'left' | 'right'; amount?: number }): P<Res>; // scroll",
    "  hover(p: Act & El & XY & { waitMs?: number }): P<Res>; // hover",
    "  // drag: source element/coords -> target element/coords",
    "  drag(p: Act & { fromElementToken?: string; fromX?: number; fromY?: number; toElementToken?: string; toX?: number;",
    "    toY?: number; captureId?: string; coordSpace?: 'screenshot' | 'screen'; button?: 'left' | 'right';",
    "    steps?: number; durationMs?: number }): P<Res>;",
    "  // windowAction: move/resize/minimize/maximize/restore/close",
    "  windowAction(p: Act & { action: 'move' | 'resize' | 'minimize' | 'maximize' | 'restore' | 'close';",
    "    x?: number; y?: number; width?: number; height?: number; allowClose?: boolean }): P<Res>;",
    "  // Clipboard: read/write plain text",
    "  readClipboard(p?: { maxChars?: number }): P<{ ok: true; text: string; length: number; truncated: boolean; empty: boolean }>;",
    "  writeClipboard(p: string | { text: string }): P<{ ok: true; length: number }>;",
    "  // Host",
    "  hostInfo(): P<{ platform: string; arch: string; hostname: string; homeDir: string; cwd: string }>; // OS/env",
    "  // shell: run command on target host",
    "  shell(p: string | { command: string; cwd?: string; timeoutMs?: number; maxOutputBytes?: number }): P<{",
    "    exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string;",
    "    stdoutTruncated: boolean; stderrTruncated: boolean; cwd: string }>;",
    "  // Files: read/write UTF-8, list dir, stat path",
    "  readFile(p: string | { path: string; offsetBytes?: number; maxBytes?: number }): P<{",
    "    path: string; content: string; bytesRead: number; offsetBytes: number; totalBytes: number; truncated: boolean }>;",
    "  writeFile(p: { path: string; content: string; mkdirp?: boolean }): P<{ path: string; bytesWritten: number }>;",
    "  listDir(p?: string | { path?: string; maxEntries?: number }): P<{",
    "    path: string; entries: { name: string; kind: string }[]; truncated: boolean }>;",
    "  stat(p: string | { path: string }): P<{ path: string; exists: boolean; kind?: string; size?: number; mtimeMs?: number }>;",
    "  // Helpers (0 RTT): find/findAll match Snap/treeText -> token; sleep pauses ms",
    "  find(s: Snap | string, q: FindQ): Match | null; findAll(s: Snap | string, q: FindQ): Match[];",
    "  sleep(ms: number): P<void>;",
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
