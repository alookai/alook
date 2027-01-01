export const COMPUTER_PLATFORMS = ["macos", "windows", "linux"] as const;
export type ComputerPlatform = (typeof COMPUTER_PLATFORMS)[number];

export const COMPUTER_ERROR_CODES = [
  "unsupported_platform", "unsupported_capability", "unsupported_operation", "permission_denied",
  "app_not_found", "app_blocked", "security_prompt_blocked",
  "window_not_found", "window_stale", "window_not_focused", "background_unavailable", "screen_locked",
  "element_not_found", "element_not_clickable", "element_not_enabled",
  "action_not_supported", "value_not_settable", "system_shortcut_blocked",
  "invalid_argument", "action_timeout", "wait_timeout",
  "verification_failed", "screenshot_failed", "accessibility_error", "helper_unavailable",
] as const;

export type ComputerErrorCode = (typeof COMPUTER_ERROR_CODES)[number];
const COMPUTER_ERROR_CODE_SET = new Set<string>(COMPUTER_ERROR_CODES);
export function isComputerErrorCode(value: unknown): value is ComputerErrorCode {
  return typeof value === "string" && COMPUTER_ERROR_CODE_SET.has(value);
}

export interface SerializedComputerError {
  error: string;
  code: ComputerErrorCode;
  hint?: string;
  details?: Readonly<Record<string, unknown>>;
}

export class ComputerError extends Error {
  readonly code: ComputerErrorCode;
  readonly hint?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  constructor(code: ComputerErrorCode, message: string, hint?: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "ComputerError";
    this.code = code;
    if (hint !== undefined) this.hint = hint;
    if (details !== undefined) this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
  toJSON(): SerializedComputerError {
    return {
      error: this.message,
      code: this.code,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isComputerError(error: unknown): error is ComputerError {
  return error instanceof ComputerError;
}

export type ComputerPermissionId = "accessibility" | "screenshots";
export type ComputerPermissionStatus = "granted" | "denied" | "not_determined" | "unsupported";
export interface ComputerPermissionState {
  id: ComputerPermissionId;
  granted: boolean;
  status: ComputerPermissionStatus;
  hint?: string;
}
export interface ComputerCapabilities {
  platform: ComputerPlatform;
  actions: Record<
    | "click" | "setValue" | "typeText" | "typeTextElement" | "pressKey" | "hotkey" | "scroll"
    | "hover" | "drag" | "clipboard" | "windowAction" | "launchApp" | "secondaryAction",
    boolean
  >;
  observation: Record<"accessibilityTree" | "treeDiff" | "screenshots" | "disabledState", boolean>;
  background: Record<"semanticActions" | "pointer" | "keyboard", boolean>;
}
export interface ComputerStatusResult {
  platform: ComputerPlatform;
  available: boolean;
  permissions: ComputerPermissionState[];
  capabilities: ComputerCapabilities;
  helperPath?: string;
  hint?: string;
}

export interface ComputerBounds { x: number; y: number; width: number; height: number }
export interface ComputerAppInfo {
  id: string;
  name: string;
  pid: number;
  bundleId?: string;
  active?: boolean;
  accessory?: boolean;
}
export interface ComputerWindowInfo {
  id: string;
  index: number;
  title: string;
  appPid: number;
  bounds?: ComputerBounds;
  minimized?: boolean;
  focused?: boolean;
}
export interface ComputerScreenshotInfo {
  captureId?: string;
  path?: string;
  format: "png" | "jpeg";
  scale?: number;
  width?: number;
  height?: number;
  annotated?: boolean;
  annotationNote?: string;
  code?: ComputerErrorCode;
  error?: string;
  hint?: string;
}
export interface ComputerSnapshot {
  id: string;
  app: ComputerAppInfo;
  window: ComputerWindowInfo;
  treeText?: string;
  elementCount: number;
  truncated?: boolean;
  treeDiff?: string;
  screenshot?: ComputerScreenshotInfo;
}

export type ComputerDeliveryMode = "background" | "foreground" | "not_applicable";
export type ComputerActionEffect = "confirmed" | "partial" | "unverifiable" | "suspected_noop";
export type ComputerActionCommitment = "committed" | "not_committed" | "unproven";
export type ComputerActionKind =
  | "click" | "setValue" | "typeText" | "pressKey" | "hotkey" | "scroll" | "hover" | "drag" | "windowAction";
export type ComputerWindowActionKind = "move" | "resize" | "minimize" | "maximize" | "restore" | "close";
export interface ComputerActionResult {
  action: ComputerActionKind;
  effect: ComputerActionEffect;
  delivery: ComputerDeliveryMode;
  route?: string;
  evidence?: string;
  committed?: ComputerActionCommitment;
  verified?: boolean;
  snapshot: ComputerSnapshot;
}

export interface ComputerWaitResult { matched: true; elapsedMs: number; snapshot: ComputerSnapshot }
export interface AppSelector { app: string; windowId?: string; windowIndex?: number }
export type ComputerAxActionKind =
  | "press" | "showMenu" | "confirm" | "increment" | "decrement" | "pick" | "cancel" | "scrollToVisible";

export type ComputerCoordSpace = "screenshot" | "screen";

export interface ActionCommonParams extends AppSelector {
  restoreWindow?: boolean;
  fullTree?: boolean;
  noScreenshot?: boolean;
  settleMs?: number;
}
export interface ElementTargetParams { elementIndex?: number; elementToken?: string; snapshotId?: string }
export interface LaunchAppParams { app: string; activate?: boolean }
export interface ListWindowsParams { app: string }

export interface ObserveParams extends ActionCommonParams {
  query?: string;
  maxElements?: number;
  elementIndex?: number;
  screenshotScale?: number;
  screenshotMaxEdge?: number;
  screenshotFormat?: "png" | "jpeg";
  annotate?: boolean;
  textOnly?: boolean;
  displayOnly?: boolean;
}

export interface ClickParams extends ActionCommonParams, ElementTargetParams {
  captureId?: string;
  x?: number;
  y?: number;
  coordSpace?: ComputerCoordSpace;
  button?: "left" | "right" | "middle";
  clicks?: number;
  axAction?: ComputerAxActionKind;
}

export interface SetValueParams extends ActionCommonParams, ElementTargetParams { value: string }
export interface TypeTextParams extends ActionCommonParams, ElementTargetParams { text: string }
export interface PressKeyParams extends ActionCommonParams { key: string; allowSystemShortcut?: boolean }
export type HotkeyParams = PressKeyParams;

export interface ScrollParams extends ActionCommonParams, ElementTargetParams {
  direction: "up" | "down" | "left" | "right";
  amount?: number;
  captureId?: string;
  x?: number;
  y?: number;
  coordSpace?: ComputerCoordSpace;
}

export interface HoverParams extends ActionCommonParams, ElementTargetParams {
  captureId?: string;
  x?: number;
  y?: number;
  coordSpace?: ComputerCoordSpace;
  waitMs?: number;
  textOnly?: boolean;
}

export interface DragParams extends ActionCommonParams {
  fromElementIndex?: number;
  fromElementToken?: string;
  fromSnapshotId?: string;
  fromX?: number;
  fromY?: number;
  toElementIndex?: number;
  toElementToken?: string;
  toSnapshotId?: string;
  toX?: number;
  toY?: number;
  snapshotId?: string;
  captureId?: string;
  coordSpace?: ComputerCoordSpace;
  button?: "left" | "right";
  steps?: number;
  durationMs?: number;
  textOnly?: boolean;
}

export interface ReadClipboardParams {
  maxChars?: number;
}

export interface ComputerClipboardReadResult {
  ok: true;
  text: string;
  length: number;
  truncated: boolean;
  empty: boolean;
}

export interface WriteClipboardParams {
  text: string;
}

export interface ComputerClipboardWriteResult {
  ok: true;
  length: number;
}

export interface CaptureDisplayParams {
  displayIndex?: number;
  format?: "png" | "jpeg";
  maxEdge?: number;
  scale?: number;
}

export interface ComputerDisplayInfo {
  index: number;
  id: string;
  x?: number;
  y?: number;
  width: number;
  height: number;
  scale: number;
  isPrimary: boolean;
}

export interface ComputerDisplayCaptureResult {
  ok: true;
  displays: ComputerDisplayInfo[];
  displayIndex: number;
  screenshot: ComputerScreenshotInfo & { path: string };
}

export interface WindowActionParams extends ActionCommonParams {
  action: ComputerWindowActionKind;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  allowClose?: boolean;
  textOnly?: boolean;
}

export interface WaitParams extends AppSelector {
  text?: string;
  enabled?: number | string;
  windowTitle?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  stableSamples?: number;
  signal?: AbortSignal;
}

export interface ComputerHelperPaths { macos?: string; windows?: string; linux?: string }
export type ComputerEnv = Readonly<Record<string, string | undefined>>;

export type ComputerAuthorizationOperation =
  | "launchApp" | "listWindows" | "observe" | "wait" | "readClipboard" | "writeClipboard"
  | "captureDisplay" | ComputerActionKind;

export interface ComputerAuthorizationContext {
  readonly platform: ComputerPlatform;
  readonly operation: ComputerAuthorizationOperation;
  readonly app: string;
  readonly windowId?: string;
  readonly windowIndex?: number;
  readonly key?: string;
  readonly allowSystemShortcut?: boolean;
  readonly elementIndex?: number;
  readonly snapshotId?: string;
  readonly captureId?: string;
  readonly windowAction?: ComputerWindowActionKind;
  readonly allowClose?: boolean;
}

export interface ComputerAuthorizationHost {
  authorizeAction?(context: ComputerAuthorizationContext): void | Promise<void>;
}

export interface ComputerDriverOptions {
  platform?: ComputerPlatform;
  assetsDir?: string;
  cacheDir?: string;
  helperPaths?: ComputerHelperPaths;
  env?: ComputerEnv;
  redactEnvPatterns?: readonly RegExp[];
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  authorization?: ComputerAuthorizationHost;
}

export interface ParsedElementToken { readonly snapshotId: string; readonly elementIndex: number }
const ELEMENT_TOKEN_RE = /^([^:\s]+):(\d+)$/;
export function formatElementToken(snapshotId: string, elementIndex: number): string {
  return `${snapshotId}:${elementIndex}`;
}
export function parseElementToken(token: string): ParsedElementToken | null {
  const match = ELEMENT_TOKEN_RE.exec(token.trim());
  if (!match) return null;
  const elementIndex = Number.parseInt(match[2]!, 10);
  return Number.isSafeInteger(elementIndex) && elementIndex >= 0
    ? { snapshotId: match[1]!, elementIndex }
    : null;
}

export const COMPUTER_COMMAND_OPS = [
  "capabilities", "permissions", "status", "listApps", "launchApp", "listWindows",
  "observe", "wait", "click", "setValue", "typeText", "pressKey", "hotkey", "scroll",
  "hover", "drag", "readClipboard", "writeClipboard", "windowAction", "captureDisplay",
] as const;
export type ComputerCommandOp = (typeof COMPUTER_COMMAND_OPS)[number];
const COMPUTER_COMMAND_OP_SET = new Set<string>(COMPUTER_COMMAND_OPS);
const COMPUTER_MUTATION_OP_SET = new Set<ComputerCommandOp>([
  "launchApp", "click", "setValue", "typeText", "pressKey", "hotkey",
  "scroll", "hover", "drag", "writeClipboard", "windowAction",
]);

export type ComputerOp = ComputerCommandOp;

export function isComputerCommandOp(value: unknown): value is ComputerCommandOp {
  return typeof value === "string" && COMPUTER_COMMAND_OP_SET.has(value);
}

export function isKnownComputerOp(op: string): op is ComputerOp {
  return isComputerCommandOp(op);
}

export function isComputerMutationOp(op: string): boolean {
  return isComputerCommandOp(op) && COMPUTER_MUTATION_OP_SET.has(op);
}

export interface ComputerCommandParamsMap {
  launchApp: LaunchAppParams;
  listWindows: ListWindowsParams;
  observe: ObserveParams;
  wait: WaitParams;
  click: ClickParams;
  setValue: SetValueParams;
  typeText: TypeTextParams;
  pressKey: PressKeyParams;
  hotkey: HotkeyParams;
  scroll: ScrollParams;
  hover: HoverParams;
  drag: DragParams;
  writeClipboard: WriteClipboardParams;
  windowAction: WindowActionParams;
}

export type ComputerCommand =
  | { op: "capabilities" | "permissions" | "status" | "listApps" }
  | { op: "readClipboard"; params?: ReadClipboardParams }
  | { op: "captureDisplay"; params?: CaptureDisplayParams }
  | { [K in keyof ComputerCommandParamsMap]: { op: K; params: ComputerCommandParamsMap[K] } }[keyof ComputerCommandParamsMap];

export type ComputerCommandResultMap = {
  [K in ComputerCommandOp]: Awaited<ReturnType<ComputerDriver[K]>>;
};

export interface ComputerExecuteOptions {
  signal?: AbortSignal;
}

export interface ComputerDriver {
  readonly platform: ComputerPlatform;
  capabilities(): ComputerCapabilities;
  permissions(): Promise<ComputerPermissionState[]>;
  status(): Promise<ComputerStatusResult>;
  dispose(): Promise<void>;
  listApps(): Promise<ComputerAppInfo[]>;
  launchApp(params: LaunchAppParams): Promise<ComputerAppInfo>;
  listWindows(params: ListWindowsParams): Promise<ComputerWindowInfo[]>;
  observe(params: ObserveParams): Promise<ComputerSnapshot>;
  wait(params: WaitParams): Promise<ComputerWaitResult>;
  click(params: ClickParams): Promise<ComputerActionResult>;
  setValue(params: SetValueParams): Promise<ComputerActionResult>;
  typeText(params: TypeTextParams): Promise<ComputerActionResult>;
  pressKey(params: PressKeyParams): Promise<ComputerActionResult>;
  hotkey(params: HotkeyParams): Promise<ComputerActionResult>;
  scroll(params: ScrollParams): Promise<ComputerActionResult>;
  hover(params: HoverParams): Promise<ComputerActionResult>;
  drag(params: DragParams): Promise<ComputerActionResult>;
  readClipboard(params?: ReadClipboardParams): Promise<ComputerClipboardReadResult>;
  writeClipboard(params: WriteClipboardParams): Promise<ComputerClipboardWriteResult>;
  windowAction(params: WindowActionParams): Promise<ComputerActionResult>;
  captureDisplay(params?: CaptureDisplayParams): Promise<ComputerDisplayCaptureResult>;
  execute<C extends ComputerCommand>(command: C, options?: ComputerExecuteOptions): Promise<ComputerCommandResultMap[C["op"]]>;
  execute(command: { op: string; params?: unknown }, options?: ComputerExecuteOptions): Promise<unknown>;
}
