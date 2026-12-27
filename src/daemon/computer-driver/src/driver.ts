import {
  ComputerError, isComputerCommandOp, isComputerError, parseElementToken,
  type AppSelector, type CaptureDisplayParams, type ClickParams, type ComputerActionKind,
  type ComputerActionResult, type ComputerAppInfo, type ComputerAuthorizationContext,
  type ComputerAuthorizationHost, type ComputerCapabilities, type ComputerClipboardReadResult,
  type ComputerClipboardWriteResult, type ComputerCommand, type ComputerCommandOp,
  type ComputerCommandResultMap, type ComputerDisplayCaptureResult, type ComputerDriver,
  type ComputerDriverOptions, type ComputerExecuteOptions, type ComputerPermissionState, type ComputerSnapshot,
  type ComputerStatusResult, type ComputerWaitResult, type ComputerWindowInfo, type DragParams,
  type ElementTargetParams, type HotkeyParams, type HoverParams,
  type LaunchAppParams, type ListWindowsParams, type ObserveParams, type PressKeyParams,
  type ReadClipboardParams, type ScrollParams, type SetValueParams, type TypeTextParams,
  type WaitParams, type WindowActionParams, type WriteClipboardParams,
} from "./contract.js";
import { createBuiltinComputerProvider } from "./providers/registry.js";
import type { ComputerProvider, ComputerProviderActionMap } from "./providers/types.js";
import { assertAppAllowed, assertKeyComboAllowed } from "./safety.js";
import {
  ComputerTreeBaselines, DEFAULT_BASELINE_MAX_WINDOWS, DEFAULT_BASELINE_TTL_MS,
  filterTreeText, parseTreeLines, type CaptureGeometry,
} from "./tree.js";

const REQUIRED_PARAMS_BY_OP: Readonly<Partial<Record<ComputerCommandOp, readonly string[]>>> = {
  launchApp: ["app"], listWindows: ["app"], observe: ["app"], wait: ["app"],
  click: ["app"], setValue: ["app", "value"], typeText: ["app", "text"],
  pressKey: ["app", "key"], hotkey: ["app", "key"], scroll: ["app", "direction"],
  hover: ["app"], drag: ["app"], writeClipboard: ["text"], windowAction: ["app", "action"],
};

export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
export const MAX_WAIT_TIMEOUT_MS = 120_000;
export const DEFAULT_WAIT_POLL_INTERVAL_MS = 200;

const VALID_SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const VALID_CLICK_BUTTONS = new Set(["left", "right", "middle"]);
const VALID_DRAG_BUTTONS = new Set(["left", "right"]);
const VALID_WINDOW_ACTIONS = new Set(["move", "resize", "minimize", "maximize", "restore", "close"]);
const VALID_AX_ACTIONS = new Set([
  "press", "showMenu", "confirm", "increment", "decrement", "pick", "cancel", "scrollToVisible",
]);
const VALID_COORD_SPACES = new Set(["screenshot", "screen"]);
const MAX_SETTLE_MS = 1_000;
const MAX_DISPLAY_CAPTURES = 16;
const DEFAULT_HOVER_WAIT_MS = 100;
const MAX_HOVER_WAIT_MS = 3_000;
const DEFAULT_DRAG_STEPS = 10;
const MIN_DRAG_STEPS = 2;
const MAX_DRAG_STEPS = 30;
const DEFAULT_DRAG_DURATION_MS = 250;
const MIN_DRAG_DURATION_MS = 50;
const MAX_DRAG_DURATION_MS = 3_000;
const DEFAULT_CLIPBOARD_MAX_CHARS = 16_384;
const MAX_CLIPBOARD_READ_CHARS = 65_536;
const MAX_CLIPBOARD_WRITE_CHARS = 196_608;
const MIN_WINDOW_DIMENSION = 50;
const MAX_WINDOW_DIMENSION = 16_384;
const MAX_COORD_ABS = 32_768;
const MAX_DISPLAY_INDEX = 64;
const MAX_SCREENSHOT_EDGE = 16_384;
const MAX_SCREENSHOT_SCALE = 8;
const PID_SELECTOR_RE = /^(?:pid:)?(\d+)$/i;

export interface CreateComputerDriverWithProviderOptions {
  authorization?: ComputerAuthorizationHost;
  maxBaselineWindows?: number;
  baselineTtlMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface ResolvedElementTarget { elementIndex?: number; snapshotId?: string }

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

function assertArg(condition: boolean, message: string, hint?: string): asserts condition {
  if (!condition) throw new ComputerError("invalid_argument", message, hint);
}

function assertAppTarget(app: unknown): string {
  assertArg(typeof app === "string" && app.trim().length > 0, '"app" must be a non-empty string.');
  assertAppAllowed(app);
  return app;
}

function assertPositiveFinite(value: unknown, field: string, max?: number): number {
  assertArg(
    typeof value === "number" && Number.isFinite(value) && value > 0 && (max === undefined || value <= max),
    max !== undefined ? `${field} must be a finite number in (0, ${max}].` : `${field} must be a positive finite number.`,
  );
  return value;
}

function assertCoordPair(x: unknown, y: unknown, labelX = "x", labelY = "y"): void {
  assertArg(
    typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= MAX_COORD_ABS
    && typeof y === "number" && Number.isFinite(y) && Math.abs(y) <= MAX_COORD_ABS,
    `${labelX} and ${labelY} must both be finite numbers within [-${MAX_COORD_ABS}, ${MAX_COORD_ABS}].`,
  );
}

function stripReservedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripReservedKeys);
  if (!value || typeof value !== "object") return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.startsWith("_")) out[key] = stripReservedKeys(entry);
  }
  return out;
}

function schemaUsageHint(): string {
  return "Run `alook computer schema` to inspect the TypeScript API.";
}

function assertCoordSpaceAndSettle(
  coordSpace: unknown,
  settleMs: unknown,
  captureId: unknown,
): void {
  assertArg(
    coordSpace === undefined || (typeof coordSpace === "string" && VALID_COORD_SPACES.has(coordSpace)),
    `Invalid coordSpace "${String(coordSpace)}".`,
  );
  if (coordSpace === "screenshot") {
    assertArg(
      typeof captureId === "string" && captureId.trim().length > 0,
      'coordSpace "screenshot" requires captureId from a recent screenshot observation.',
    );
  }
  assertArg(
    settleMs === undefined
      || (typeof settleMs === "number" && Number.isFinite(settleMs) && settleMs >= 0 && settleMs <= MAX_SETTLE_MS),
    `settleMs must be a finite number in [0, ${MAX_SETTLE_MS}].`,
  );
}

function buildCaptureGeometry(
  bounds: { x: number; y: number; width: number; height: number },
  shot: { width?: number; height?: number; scale?: number },
): CaptureGeometry {
  const scaleX = typeof shot.width === "number" && shot.width > 0
    ? shot.width / bounds.width
    : (typeof shot.scale === "number" && shot.scale > 0 ? shot.scale : 1);
  const scaleY = typeof shot.height === "number" && shot.height > 0
    ? shot.height / bounds.height
    : scaleX;
  return {
    originX: bounds.x,
    originY: bounds.y,
    scaleX,
    scaleY,
    width: shot.width ?? Math.round(bounds.width * scaleX),
    height: shot.height ?? Math.round(bounds.height * scaleY),
  };
}

function assertParamsObject<T>(value: unknown, op: ComputerCommandOp): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const required = REQUIRED_PARAMS_BY_OP[op] ?? [];
    const suffix = required.length > 0 ? ` (required: ${required.join(", ")})` : "";
    throw new ComputerError("invalid_argument", `Command "${op}" requires a params object${suffix}.`, schemaUsageHint());
  }
  return stripReservedKeys(value) as T;
}

function selectorKey(selector: AppSelector): string {
  const appKey = selector.app.trim().toLowerCase();
  if (selector.windowId !== undefined) return `${appKey}|id:${selector.windowId}`;
  if (selector.windowIndex !== undefined) return `${appKey}|idx:${selector.windowIndex}`;
  return `${appKey}|default`;
}

function matchesSnapshotId(candidate: string, expected: string): boolean {
  return candidate === expected || (candidate.length > 1 && candidate.startsWith("s") && candidate.slice(1) === expected);
}

function resolveElementTarget(input: ElementTargetParams): ResolvedElementTarget {
  let elementIndex = input.elementIndex;
  let snapshotId = input.snapshotId?.trim() || undefined;
  assertArg(input.snapshotId === undefined || Boolean(snapshotId), "snapshotId must be a non-empty string when provided.");
  assertArg(elementIndex === undefined || (Number.isInteger(elementIndex) && elementIndex >= 0), "elementIndex must be a non-negative integer.");

  if (input.elementToken !== undefined) {
    const parsed = parseElementToken(input.elementToken);
    assertArg(parsed !== null, `Invalid elementToken "${input.elementToken}".`, 'Expected format "<snapshotId>:<elementIndex>".');
    assertArg(elementIndex === undefined || elementIndex === parsed.elementIndex, `elementIndex (${elementIndex}) conflicts with elementToken index (${parsed.elementIndex}).`);
    assertArg(
      snapshotId === undefined || matchesSnapshotId(parsed.snapshotId, snapshotId),
      `snapshotId ("${snapshotId}") conflicts with elementToken snapshot ("${parsed.snapshotId}").`,
    );
    elementIndex = parsed.elementIndex;
    snapshotId = snapshotId ?? parsed.snapshotId;
  }
  return omitUndefined({ elementIndex, snapshotId });
}

function matchesWaitPredicates(snapshot: ComputerSnapshot, params: WaitParams): boolean {
  const text = snapshot.treeText ?? snapshot.treeDiff ?? "";
  if (params.windowTitle !== undefined && !snapshot.window.title.toLowerCase().includes(params.windowTitle.toLowerCase())) return false;
  if (params.text !== undefined && !text.toLowerCase().includes(params.text.toLowerCase())) return false;
  if (params.enabled !== undefined) {
    const lines = parseTreeLines(text);
    if (typeof params.enabled === "number") {
      const target = lines.find((line) => line.index === params.enabled);
      if (!target || target.disabled) return false;
    } else if (!lines.some((line) => line.raw.toLowerCase().includes(String(params.enabled).toLowerCase()) && !line.disabled)) {
      return false;
    }
  }
  return true;
}

export function createComputerDriverWithProvider(
  provider: ComputerProvider,
  options: CreateComputerDriverWithProviderOptions = {},
): ComputerDriver {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const maxWindows = options.maxBaselineWindows ?? DEFAULT_BASELINE_MAX_WINDOWS;
  const baselineTtlMs = options.baselineTtlMs ?? DEFAULT_BASELINE_TTL_MS;
  const maxSelectorEntries = maxWindows * 2;
  const baselines = new ComputerTreeBaselines({ maxWindows, ttlMs: baselineTtlMs, now });
  const windowKeyBySelector = new Map<string, string>();
  const displayCaptures = new Map<string, { geometry: CaptureGeometry; updatedAt: number }>();

  const pruneDisplayCaptures = (): void => {
    const nowMs = now();
    for (const [id, entry] of displayCaptures) {
      if (nowMs - entry.updatedAt > baselineTtlMs) displayCaptures.delete(id);
    }
  };

  const getDisplayCaptureGeometry = (captureId: string): CaptureGeometry | undefined => {
    pruneDisplayCaptures();
    return displayCaptures.get(captureId)?.geometry;
  };

  const mapScreenshotPoint = (
    x: number,
    y: number,
    geometry: CaptureGeometry | undefined,
    coordSpace?: "screenshot" | "screen",
  ): { x: number; y: number } => {
    if (!geometry || coordSpace === "screen") return { x, y };
    assertArg(
      x >= 0 && x <= geometry.width && y >= 0 && y <= geometry.height,
      `Screenshot coordinates (${x}, ${y}) are outside captured image bounds [0..${geometry.width}, 0..${geometry.height}].`,
      'Pass coordSpace: "screen" when supplying OS screen coordinates outside the captured image.',
    );
    return {
      x: Math.round(geometry.originX + x / geometry.scaleX),
      y: Math.round(geometry.originY + y / geometry.scaleY),
    };
  };

  const resolveFreshCaptureGeometry = (selector: AppSelector, captureId?: string): CaptureGeometry | undefined => {
    if (captureId === undefined) return undefined;
    const trimmed = captureId.trim();
    const displayGeo = getDisplayCaptureGeometry(trimmed);
    if (displayGeo) return displayGeo;
    const windowKey = windowKeyBySelector.get(selectorKey(selector));
    return windowKey !== undefined ? baselines.getLatestCaptureGeometry(windowKey) : undefined;
  };

  const setSelectorMapping = (key: string, windowKey: string): void => {
    windowKeyBySelector.delete(key);
    windowKeyBySelector.set(key, windowKey);
    while (windowKeyBySelector.size > maxSelectorEntries) {
      const oldest = windowKeyBySelector.keys().next().value;
      if (oldest === undefined) break;
      windowKeyBySelector.delete(oldest);
    }
  };

  let queue: Promise<void> = Promise.resolve();
  const assertNotAborted = (signal?: AbortSignal, op = "computer"): void => {
    if (signal?.aborted) {
      throw new ComputerError("action_timeout", `${op} cancelled.`);
    }
  };
  const enqueue = <T>(work: () => Promise<T>, signal?: AbortSignal, op = "computer"): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(new ComputerError("action_timeout", `${op} cancelled.`));
    }
    const run = queue.then(async () => {
      assertNotAborted(signal, op);
      return work();
    });
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  const authorize = async (context: Omit<ComputerAuthorizationContext, "platform">): Promise<void> => {
    if (!options.authorization?.authorizeAction) return;
    try {
      await options.authorization.authorizeAction({ platform: provider.platform, ...context });
    } catch (err) {
      if (isComputerError(err)) throw err;
      throw new ComputerError(
        "permission_denied",
        `Action "${context.operation}" denied by authorization policy: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const assertFreshness = (selector: AppSelector, snapshotId?: string, captureId?: string): void => {
    const windowKey = windowKeyBySelector.get(selectorKey(selector));
    if (snapshotId !== undefined) {
      const latestId = windowKey !== undefined ? baselines.getLatestSnapshotId(windowKey) : undefined;
      if (latestId === undefined || !matchesSnapshotId(snapshotId, latestId)) {
        throw new ComputerError(
          "window_stale",
          `Snapshot "${snapshotId}" is stale or unknown for "${selector.app}"${latestId ? ` (latest is "${latestId}")` : ""}.`,
          "Re-observe the window to obtain a fresh snapshotId or elementToken before acting.",
          latestId ? { latestSnapshotId: latestId } : undefined,
        );
      }
    }
    if (captureId !== undefined) {
      const trimmed = captureId.trim();
      assertArg(trimmed.length > 0, "captureId must be a non-empty string when provided.");
      if (getDisplayCaptureGeometry(trimmed)) return;
      const latestCapture = windowKey !== undefined ? baselines.getLatestCaptureId(windowKey) : undefined;
      if (latestCapture !== trimmed) {
        throw new ComputerError(
          "window_stale",
          `Capture "${trimmed}" is stale or unknown for "${selector.app}"${latestCapture ? ` (latest is "${latestCapture}")` : ""}.`,
          "Re-observe with a fresh screenshot before acting on coordinates.",
          latestCapture ? { latestCaptureId: latestCapture } : undefined,
        );
      }
    }
  };

  const finalizeSnapshot = (
    selector: AppSelector,
    snapshot: ComputerSnapshot,
    opts: {
      fullTree?: boolean;
      query?: string;
      maxElements?: number;
      displayOnly?: boolean;
      subtreeIndex?: number;
      clearCapture?: boolean;
    } = {},
  ): ComputerSnapshot => {
    assertAppAllowed(snapshot.app);
    const windowKey = `${snapshot.app.pid}:${snapshot.window.id}`;
    const hasFilter = Boolean(opts.query?.trim()) || opts.maxElements !== undefined || opts.subtreeIndex !== undefined;
    const hasValidShot = Boolean(snapshot.screenshot && !snapshot.screenshot.error);
    const captureId = hasValidShot ? (snapshot.screenshot!.captureId ?? snapshot.id) : undefined;
    const normalized: ComputerSnapshot = hasValidShot && snapshot.screenshot!.captureId === undefined
      ? { ...snapshot, screenshot: { ...snapshot.screenshot!, captureId: snapshot.id } }
      : snapshot;

    const rawTreeText = normalized.treeText ?? "";
    const captureGeometry =
      hasValidShot && normalized.window.bounds && normalized.window.bounds.width > 0 && normalized.window.bounds.height > 0
        ? buildCaptureGeometry(normalized.window.bounds, normalized.screenshot!)
        : undefined;
    let diff: string | undefined;
    if (!opts.displayOnly && opts.subtreeIndex === undefined) {
      const prevGeo = baselines.getLatestCaptureGeometry(windowKey);
      const bounds = normalized.window.bounds;
      const boundsChanged = Boolean(
        !hasValidShot
        && prevGeo
        && bounds
        && (
          bounds.x !== prevGeo.originX
          || bounds.y !== prevGeo.originY
          || Math.abs(bounds.width - prevGeo.width / prevGeo.scaleX) > 1
          || Math.abs(bounds.height - prevGeo.height / prevGeo.scaleY) > 1
        ),
      );
      diff = baselines.update(windowKey, rawTreeText, {
        fullTree: opts.fullTree === true || hasFilter,
        snapshotId: normalized.id,
        captureId,
        captureGeometry,
        clearCapture: opts.clearCapture === true || boundsChanged,
      });
      setSelectorMapping(selectorKey(selector), windowKey);
      for (const appName of new Set([selector.app, normalized.app.name, normalized.app.bundleId].filter((v): v is string => Boolean(v)))) {
        setSelectorMapping(selectorKey({ app: appName, windowId: normalized.window.id }), windowKey);
        setSelectorMapping(selectorKey({ app: appName, windowIndex: normalized.window.index }), windowKey);
        if (selector.windowId === undefined && selector.windowIndex === undefined) {
          setSelectorMapping(selectorKey({ app: appName }), windowKey);
        }
      }
    }

    const { treeDiff: _ignored, treeText: _rawTree, ...restWithoutTree } = normalized;
    if (Boolean(opts.query?.trim()) || opts.maxElements !== undefined) {
      const filtered = filterTreeText(rawTreeText, { query: opts.query, maxElements: opts.maxElements });
      return { ...restWithoutTree, treeText: filtered.treeText, elementCount: filtered.elementCount, truncated: normalized.truncated === true || filtered.truncated };
    }
    if (diff !== undefined && opts.fullTree !== true) {
      return { ...restWithoutTree, treeDiff: diff };
    }
    return { ...restWithoutTree, treeText: rawTreeText };
  };

  const evictWindowBaseline = (windowKey: string | undefined): void => {
    if (!windowKey) return;
    baselines.clear(windowKey);
    for (const [k, v] of windowKeyBySelector) {
      if (v === windowKey) windowKeyBySelector.delete(k);
    }
  };

  const assertPidSelectorAllowed = async (app: string): Promise<void> => {
    const pidMatch = PID_SELECTOR_RE.exec(app.trim());
    if (!pidMatch) return;
    const targetPid = Number.parseInt(pidMatch[1]!, 10);
    const matched = (await provider.listApps()).find((a) => a.pid === targetPid);
    if (matched) assertAppAllowed(matched);
  };

  const runAction = <K extends ComputerActionKind>(
    kind: K,
    params: ComputerProviderActionMap[K],
    target: ResolvedElementTarget = {},
    signal?: AbortSignal,
    extra?: {
      extraSnapshotId?: string;
      mapParams?: (geo: CaptureGeometry | undefined) => Partial<ComputerProviderActionMap[K]>;
    },
  ): Promise<ComputerActionResult> => {
    const meta = params as AppSelector & {
      fullTree?: boolean;
      captureId?: string;
      coordSpace?: "screenshot" | "screen";
      settleMs?: number;
      x?: number;
      y?: number;
      key?: string;
      allowSystemShortcut?: boolean;
    };
    assertAppTarget(meta.app);
    assertCoordSpaceAndSettle(meta.coordSpace, meta.settleMs, meta.captureId);
    return enqueue(async () => {
      await assertPidSelectorAllowed(meta.app);
      assertNotAborted(signal, kind);
      assertFreshness(meta, target.snapshotId, meta.captureId);
      if (extra?.extraSnapshotId !== undefined) assertFreshness(meta, extra.extraSnapshotId, undefined);
      await authorize({
        operation: kind,
        app: meta.app,
        ...omitUndefined({
          windowId: meta.windowId, windowIndex: meta.windowIndex, elementIndex: target.elementIndex,
          snapshotId: target.snapshotId ?? extra?.extraSnapshotId, captureId: meta.captureId,
          key: meta.key, allowSystemShortcut: meta.allowSystemShortcut,
        }),
      });
      assertNotAborted(signal, kind);
      let mapped: Partial<ComputerProviderActionMap[K]> = {};
      if (meta.captureId !== undefined) {
        if (extra?.mapParams) {
          mapped = extra.mapParams(resolveFreshCaptureGeometry(meta, meta.captureId));
        } else if (meta.x !== undefined && meta.y !== undefined) {
          mapped = mapScreenshotPoint(
            meta.x,
            meta.y,
            resolveFreshCaptureGeometry(meta, meta.captureId),
            meta.coordSpace,
          ) as unknown as Partial<ComputerProviderActionMap[K]>;
        }
      }
      const baseParams = extra?.mapParams ? params : { ...params, ...target };
      const result = await provider.action(kind, { ...baseParams, ...mapped } as ComputerProviderActionMap[K]);
      return { ...result, snapshot: finalizeSnapshot(meta, result.snapshot, { fullTree: meta.fullTree }) };
    }, signal, kind);
  };

  const capabilities = (): ComputerCapabilities => provider.capabilities();
  const permissions = (signal?: AbortSignal): Promise<ComputerPermissionState[]> =>
    enqueue(() => provider.permissions(), signal, "permissions");
  const listApps = (signal?: AbortSignal): Promise<ComputerAppInfo[]> =>
    enqueue(() => provider.listApps(), signal, "listApps");
  const status = (signal?: AbortSignal): Promise<ComputerStatusResult> =>
    enqueue(async () => {
      const caps = provider.capabilities();
      const perms = await provider.permissions();
      const available = caps.observation.accessibilityTree && Boolean(perms.find((p) => p.id === "accessibility")?.granted);
      return {
        platform: provider.platform,
        available,
        permissions: perms,
        capabilities: caps,
        ...omitUndefined({
          helperPath: provider.helperPath?.(),
          hint: !available ? perms.find((p) => !p.granted && p.hint)?.hint : undefined,
        }),
      };
    }, signal, "status");

  const launchApp = async (params: LaunchAppParams, signal?: AbortSignal): Promise<ComputerAppInfo> => {
    assertAppTarget(params.app);
    assertArg(!/\p{Cc}/u.test(params.app), '"app" must not contain control characters or NUL bytes.');
    return enqueue(async () => {
      await authorize({ operation: "launchApp", app: params.app });
      assertNotAborted(signal, "launchApp");
      const app = await provider.launchApp(params);
      assertAppAllowed(app);
      return app;
    }, signal, "launchApp");
  };

  const listWindows = async (params: ListWindowsParams, signal?: AbortSignal): Promise<ComputerWindowInfo[]> => {
    assertAppTarget(params.app);
    return enqueue(async () => {
      await assertPidSelectorAllowed(params.app);
      await authorize({ operation: "listWindows", app: params.app });
      assertNotAborted(signal, "listWindows");
      return provider.listWindows(params);
    }, signal, "listWindows");
  };

  const observe = async (params: ObserveParams, signal?: AbortSignal): Promise<ComputerSnapshot> => {
    assertAppTarget(params.app);
    assertArg(params.maxElements === undefined || (Number.isInteger(params.maxElements) && params.maxElements >= 1), "maxElements must be a positive integer.");
    assertArg(params.elementIndex === undefined || (Number.isInteger(params.elementIndex) && params.elementIndex >= 0), "elementIndex must be a non-negative integer.");
    if (params.screenshotScale !== undefined) assertPositiveFinite(params.screenshotScale, "screenshotScale", MAX_SCREENSHOT_SCALE);
    assertArg(params.screenshotMaxEdge === undefined || (Number.isInteger(params.screenshotMaxEdge) && params.screenshotMaxEdge >= 1 && params.screenshotMaxEdge <= MAX_SCREENSHOT_EDGE), `screenshotMaxEdge must be an integer in [1, ${MAX_SCREENSHOT_EDGE}].`);
    const providerParams: ObserveParams = params.textOnly ? { ...params, noScreenshot: true } : params;
    return enqueue(async () => {
      await assertPidSelectorAllowed(params.app);
      await authorize({
        operation: "observe",
        app: params.app,
        ...omitUndefined({ windowId: params.windowId, windowIndex: params.windowIndex, elementIndex: params.elementIndex }),
      });
      assertNotAborted(signal, "observe");
      const snapshot = await provider.getAppState(providerParams);
      return finalizeSnapshot(params, snapshot, {
        fullTree: params.fullTree, query: params.query, maxElements: params.maxElements,
        displayOnly: params.displayOnly, subtreeIndex: params.elementIndex,
      });
    }, signal, "observe");
  };

  const click = async (params: ClickParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    const target = resolveElementTarget(params);
    const hasCoords = params.x !== undefined || params.y !== undefined;
    assertArg(target.elementIndex !== undefined || hasCoords, "click requires elementIndex, elementToken, or both x and y coordinates.");
    if (hasCoords) assertCoordPair(params.x, params.y);
    assertArg(params.clicks === undefined || (Number.isInteger(params.clicks) && params.clicks >= 1), "clicks must be a positive integer.");
    assertArg(params.button === undefined || VALID_CLICK_BUTTONS.has(params.button), `Invalid click button "${String(params.button)}".`);
    assertArg(params.axAction === undefined || VALID_AX_ACTIONS.has(params.axAction), `Invalid axAction "${String(params.axAction)}".`);
    if (params.axAction !== undefined) {
      if (provider.platform !== "macos") {
        throw new ComputerError(
          "unsupported_capability",
          `axAction "${params.axAction}" is only supported on macOS.`,
          "Omit axAction to use the standard platform click path on Windows/Linux.",
        );
      }
      assertArg(target.elementIndex !== undefined, "axAction requires elementIndex or elementToken.");
    }
    return runAction("click", params, target, signal);
  };

  const setValue = async (params: SetValueParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    const target = resolveElementTarget(params);
    assertArg(target.elementIndex !== undefined, "setValue requires elementIndex or elementToken.");
    assertArg(typeof params.value === "string", "value must be a string.");
    return runAction("setValue", params, target, signal);
  };

  const typeText = async (params: TypeTextParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    assertArg(typeof params.text === "string", "text must be a string.");
    return runAction("typeText", params, resolveElementTarget(params), signal);
  };

  const runKeyAction = (kind: "pressKey" | "hotkey") =>
    async (params: PressKeyParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
      assertArg(typeof params.key === "string" && params.key.trim().length > 0, '"key" must be a non-empty string.');
      const canonicalKey = assertKeyComboAllowed(params.key, {
        platform: provider.platform,
        allowSystemShortcut: params.allowSystemShortcut,
      });
      return runAction(kind, { ...params, key: canonicalKey }, {}, signal);
    };
  const pressKey = runKeyAction("pressKey");
  const hotkey: (params: HotkeyParams, signal?: AbortSignal) => Promise<ComputerActionResult> = runKeyAction("hotkey");

  const scroll = async (params: ScrollParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    assertArg(VALID_SCROLL_DIRECTIONS.has(params.direction), `Invalid scroll direction "${String(params.direction)}".`);
    if (params.x !== undefined || params.y !== undefined) assertCoordPair(params.x, params.y);
    assertArg(params.amount === undefined || (typeof params.amount === "number" && Number.isFinite(params.amount) && params.amount >= 1), "amount must be a finite number >= 1.");
    return runAction("scroll", params, resolveElementTarget(params), signal);
  };

  const hover = async (params: HoverParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    const target = resolveElementTarget(params);
    const hasCoords = params.x !== undefined || params.y !== undefined;
    assertArg(target.elementIndex !== undefined || hasCoords, "hover requires elementIndex, elementToken, or both x and y coordinates.");
    if (hasCoords) {
      assertCoordPair(params.x, params.y);
      assertArg(typeof params.captureId === "string" && params.captureId.trim().length > 0, "hover with coordinates requires captureId from a recent screenshot observation.");
    }
    assertArg(params.waitMs === undefined || (typeof params.waitMs === "number" && Number.isFinite(params.waitMs) && params.waitMs >= 0), "waitMs must be a non-negative finite number.");
    const waitMs = Math.min(MAX_HOVER_WAIT_MS, Math.round(params.waitMs ?? DEFAULT_HOVER_WAIT_MS));
    const providerParams: HoverParams = { ...params, waitMs, ...(params.textOnly ? { noScreenshot: true } : {}) };
    return runAction("hover", providerParams, target, signal);
  };

  const drag = async (params: DragParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    assertAppTarget(params.app);
    const fromTarget = resolveElementTarget({
      elementIndex: params.fromElementIndex,
      elementToken: params.fromElementToken,
      snapshotId: params.fromSnapshotId ?? params.snapshotId,
    });
    const toTarget = resolveElementTarget({
      elementIndex: params.toElementIndex,
      elementToken: params.toElementToken,
      snapshotId: params.toSnapshotId ?? params.snapshotId,
    });
    const hasFromCoords = params.fromX !== undefined || params.fromY !== undefined;
    const hasToCoords = params.toX !== undefined || params.toY !== undefined;
    assertArg(fromTarget.elementIndex !== undefined || hasFromCoords, "drag requires fromElementIndex/fromElementToken or both fromX and fromY coordinates.");
    assertArg(toTarget.elementIndex !== undefined || hasToCoords, "drag requires toElementIndex/toElementToken or both toX and toY coordinates.");
    if (hasFromCoords) assertCoordPair(params.fromX, params.fromY, "fromX", "fromY");
    if (hasToCoords) assertCoordPair(params.toX, params.toY, "toX", "toY");
    if (hasFromCoords || hasToCoords) {
      assertArg(typeof params.captureId === "string" && params.captureId.trim().length > 0, "drag with coordinates requires captureId from a recent screenshot observation.");
    }
    assertArg(params.button === undefined || VALID_DRAG_BUTTONS.has(params.button), `Invalid drag button "${String(params.button)}".`);
    assertArg(params.steps === undefined || (Number.isInteger(params.steps) && params.steps >= 1), "steps must be a positive integer.");
    assertArg(params.durationMs === undefined || (typeof params.durationMs === "number" && Number.isFinite(params.durationMs) && params.durationMs >= 0), "durationMs must be a non-negative finite number.");
    assertCoordSpaceAndSettle(params.coordSpace, params.settleMs, params.captureId);
    const steps = Math.max(MIN_DRAG_STEPS, Math.min(MAX_DRAG_STEPS, params.steps ?? DEFAULT_DRAG_STEPS));
    const durationMs = Math.max(MIN_DRAG_DURATION_MS, Math.min(MAX_DRAG_DURATION_MS, Math.round(params.durationMs ?? DEFAULT_DRAG_DURATION_MS)));
    const providerParams: DragParams = {
      ...params,
      ...(fromTarget.elementIndex !== undefined ? { fromElementIndex: fromTarget.elementIndex } : {}),
      ...(toTarget.elementIndex !== undefined ? { toElementIndex: toTarget.elementIndex } : {}),
      button: params.button ?? "left",
      steps,
      durationMs,
      ...(params.textOnly ? { noScreenshot: true } : {}),
    };
    return runAction("drag", providerParams, fromTarget, signal, {
      extraSnapshotId: toTarget.snapshotId,
      mapParams: (geo) => {
        const out: Partial<DragParams> = {};
        if (hasFromCoords && params.fromX !== undefined && params.fromY !== undefined) {
          const pt = mapScreenshotPoint(params.fromX, params.fromY, geo, params.coordSpace);
          out.fromX = pt.x;
          out.fromY = pt.y;
        }
        if (hasToCoords && params.toX !== undefined && params.toY !== undefined) {
          const pt = mapScreenshotPoint(params.toX, params.toY, geo, params.coordSpace);
          out.toX = pt.x;
          out.toY = pt.y;
        }
        return out;
      },
    });
  };

  const readClipboard = async (params: ReadClipboardParams = {}, signal?: AbortSignal): Promise<ComputerClipboardReadResult> => {
    assertArg(params.maxChars === undefined || (Number.isInteger(params.maxChars) && params.maxChars >= 1), "maxChars must be a positive integer.");
    const maxChars = Math.min(MAX_CLIPBOARD_READ_CHARS, params.maxChars ?? DEFAULT_CLIPBOARD_MAX_CHARS);
    return enqueue(async () => {
      await authorize({ operation: "readClipboard", app: "" });
      assertNotAborted(signal, "readClipboard");
      const res = await provider.readClipboard({ maxChars });
      const text = res.text.length > maxChars ? res.text.slice(0, maxChars) : res.text;
      return {
        ok: true,
        text,
        length: res.length,
        truncated: res.truncated || res.text.length > maxChars,
        empty: res.length === 0,
      };
    }, signal, "readClipboard");
  };

  const writeClipboard = async (params: WriteClipboardParams, signal?: AbortSignal): Promise<ComputerClipboardWriteResult> => {
    assertArg(typeof params.text === "string", "text must be a string.");
    assertArg(!params.text.includes("\0"), "Clipboard text must not contain NUL bytes.");
    assertArg(params.text.length <= MAX_CLIPBOARD_WRITE_CHARS, `Clipboard text exceeds maximum length of ${MAX_CLIPBOARD_WRITE_CHARS} characters.`);
    return enqueue(async () => {
      await authorize({ operation: "writeClipboard", app: "" });
      assertNotAborted(signal, "writeClipboard");
      const res = await provider.writeClipboard({ text: params.text });
      return { ok: true, length: res.length };
    }, signal, "writeClipboard");
  };

  const windowAction = async (params: WindowActionParams, signal?: AbortSignal): Promise<ComputerActionResult> => {
    assertAppTarget(params.app);
    assertArg(VALID_WINDOW_ACTIONS.has(params.action), `Invalid windowAction "${String(params.action)}".`);
    if (params.action === "move") assertCoordPair(params.x, params.y);
    if (params.action === "resize") {
      assertArg(
        typeof params.width === "number" && Number.isFinite(params.width) && params.width >= MIN_WINDOW_DIMENSION && params.width <= MAX_WINDOW_DIMENSION
        && typeof params.height === "number" && Number.isFinite(params.height) && params.height >= MIN_WINDOW_DIMENSION && params.height <= MAX_WINDOW_DIMENSION,
        `windowAction "resize" requires finite width and height in [${MIN_WINDOW_DIMENSION}, ${MAX_WINDOW_DIMENSION}].`,
      );
    }
    if (params.action === "close" && params.allowClose !== true) {
      throw new ComputerError(
        "permission_denied",
        'Closing a window requires explicit "allowClose": true.',
        'Pass "allowClose": true to explicitly permit closing this window.',
      );
    }
    const providerParams: WindowActionParams = {
      ...params,
      ...(params.textOnly || params.action === "close" || params.action === "minimize" ? { noScreenshot: true } : {}),
    };
    return enqueue(async () => {
      await assertPidSelectorAllowed(params.app);
      await authorize({
        operation: "windowAction",
        app: params.app,
        ...omitUndefined({
          windowId: params.windowId,
          windowIndex: params.windowIndex,
          windowAction: params.action,
          allowClose: params.allowClose,
        }),
      });
      assertNotAborted(signal, "windowAction");
      const prevKey = windowKeyBySelector.get(selectorKey(params));
      const result = await provider.action("windowAction", providerParams);
      if (params.action === "close") {
        evictWindowBaseline(prevKey);
        evictWindowBaseline(`${result.snapshot.app.pid}:${result.snapshot.window.id}`);
      }
      return {
        ...result,
        snapshot: finalizeSnapshot(params, result.snapshot, {
          fullTree: params.fullTree,
          displayOnly: params.action === "close",
          clearCapture: true,
        }),
      };
    }, signal, "windowAction");
  };

  const wait = async (params: WaitParams, signal?: AbortSignal): Promise<ComputerWaitResult> => {
    assertAppTarget(params.app);
    assertArg(params.text !== undefined || params.enabled !== undefined || params.windowTitle !== undefined, "wait requires at least one condition: text, enabled, or windowTitle.");
    const timeoutMs = Math.min(assertPositiveFinite(params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, "timeoutMs"), MAX_WAIT_TIMEOUT_MS);
    const pollIntervalMs = assertPositiveFinite(params.pollIntervalMs ?? DEFAULT_WAIT_POLL_INTERVAL_MS, "pollIntervalMs");
    const stableSamples = params.stableSamples ?? 1;
    assertArg(Number.isInteger(stableSamples) && stableSamples >= 1 && stableSamples <= 5, "stableSamples must be an integer between 1 and 5.");
    const waitSignal = signal ?? params.signal;

    return enqueue(async () => {
      const checkAborted = () => {
        if (waitSignal?.aborted) {
          throw new ComputerError("action_timeout", `wait cancelled for "${params.app}".`);
        }
      };
      checkAborted();
      await assertPidSelectorAllowed(params.app);
      await authorize({ operation: "wait", app: params.app, ...omitUndefined({ windowId: params.windowId, windowIndex: params.windowIndex }) });
      const startedAt = now();
      const deadline = startedAt + timeoutMs;
      let consecutiveMatches = 0;

      while (true) {
        checkAborted();
        const snapshot = await provider.getAppState({ app: params.app, windowId: params.windowId, windowIndex: params.windowIndex, noScreenshot: true });
        assertAppAllowed(snapshot.app);
        if (matchesWaitPredicates(snapshot, params)) {
          consecutiveMatches += 1;
          if (consecutiveMatches >= stableSamples) {
            return { matched: true, elapsedMs: Math.max(0, now() - startedAt), snapshot: finalizeSnapshot(params, snapshot) };
          }
        } else {
          consecutiveMatches = 0;
        }
        checkAborted();
        const remaining = deadline - now();
        if (remaining <= 0) {
          const detail = [
            params.windowTitle !== undefined ? `windowTitle="${params.windowTitle}"` : "",
            params.text !== undefined ? `text="${params.text}"` : "",
            params.enabled !== undefined ? `enabled=${JSON.stringify(params.enabled)}` : "",
          ].filter(Boolean).join(", ");
          throw new ComputerError("wait_timeout", `Timed out after ${timeoutMs}ms waiting for ${detail} in "${params.app}".`);
        }
        const waitMs = Math.min(pollIntervalMs, remaining);
        if (waitSignal) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new ComputerError("action_timeout", `wait cancelled for "${params.app}".`));
            if (waitSignal.aborted) {
              onAbort();
              return;
            }
            waitSignal.addEventListener("abort", onAbort, { once: true });
            void sleep(waitMs).then(
              () => {
                waitSignal.removeEventListener("abort", onAbort);
                resolve();
              },
              (err) => {
                waitSignal.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          });
        } else {
          await sleep(waitMs);
        }
      }
    }, waitSignal, "wait");
  };

  const captureDisplay = async (params: CaptureDisplayParams = {}, signal?: AbortSignal): Promise<ComputerDisplayCaptureResult> => {
    assertArg(
      params.displayIndex === undefined || (Number.isInteger(params.displayIndex) && params.displayIndex >= 0 && params.displayIndex <= MAX_DISPLAY_INDEX),
      `displayIndex must be an integer in [0, ${MAX_DISPLAY_INDEX}].`,
    );
    assertArg(
      params.format === undefined || params.format === "png" || params.format === "jpeg",
      `Invalid screenshot format "${String(params.format)}".`,
    );
    assertArg(
      params.maxEdge === undefined || (Number.isInteger(params.maxEdge) && params.maxEdge >= 1 && params.maxEdge <= MAX_SCREENSHOT_EDGE),
      `maxEdge must be an integer in [1, ${MAX_SCREENSHOT_EDGE}].`,
    );
    if (params.scale !== undefined) assertPositiveFinite(params.scale, "scale", MAX_SCREENSHOT_SCALE);
    return enqueue(async () => {
      await authorize({ operation: "captureDisplay", app: "" });
      assertNotAborted(signal, "captureDisplay");
      const res = await provider.captureDisplay(params);
      const cid = res.screenshot.captureId;
      const disp = res.displays.find((d) => d.index === res.displayIndex) ?? res.displays[res.displayIndex];
      if (cid && disp && disp.width > 0 && disp.height > 0) {
        pruneDisplayCaptures();
        displayCaptures.delete(cid);
        displayCaptures.set(cid, {
          updatedAt: now(),
          geometry: buildCaptureGeometry(
            { x: disp.x ?? 0, y: disp.y ?? 0, width: disp.width, height: disp.height },
            res.screenshot,
          ),
        });
        while (displayCaptures.size > MAX_DISPLAY_CAPTURES) {
          const oldest = displayCaptures.keys().next().value;
          if (oldest === undefined) break;
          displayCaptures.delete(oldest);
        }
      }
      return res;
    }, signal, "captureDisplay");
  };

  const dispose = (): Promise<void> => {
    baselines.clear();
    windowKeyBySelector.clear();
    displayCaptures.clear();
    return enqueue(() => provider.dispose());
  };

  const commandHandlers: Readonly<Record<string, (params: unknown, signal?: AbortSignal) => unknown>> = {
    capabilities: () => capabilities(),
    permissions: (_p, s) => permissions(s),
    status: (_p, s) => status(s),
    listApps: (_p, s) => listApps(s),
    launchApp: (p, s) => launchApp(assertParamsObject<LaunchAppParams>(p, "launchApp"), s),
    listWindows: (p, s) => listWindows(assertParamsObject<ListWindowsParams>(p, "listWindows"), s),
    observe: (p, s) => observe(assertParamsObject<ObserveParams>(p, "observe"), s),
    wait: (p, s) => wait(assertParamsObject<WaitParams>(p, "wait"), s),
    click: (p, s) => click(assertParamsObject<ClickParams>(p, "click"), s),
    setValue: (p, s) => setValue(assertParamsObject<SetValueParams>(p, "setValue"), s),
    typeText: (p, s) => typeText(assertParamsObject<TypeTextParams>(p, "typeText"), s),
    pressKey: (p, s) => pressKey(assertParamsObject<PressKeyParams>(p, "pressKey"), s),
    hotkey: (p, s) => hotkey(assertParamsObject<HotkeyParams>(p, "hotkey"), s),
    scroll: (p, s) => scroll(assertParamsObject<ScrollParams>(p, "scroll"), s),
    hover: (p, s) => hover(assertParamsObject<HoverParams>(p, "hover"), s),
    drag: (p, s) => drag(assertParamsObject<DragParams>(p, "drag"), s),
    readClipboard: (p, s) => readClipboard(p === undefined ? {} : assertParamsObject<ReadClipboardParams>(p, "readClipboard"), s),
    writeClipboard: (p, s) => writeClipboard(assertParamsObject<WriteClipboardParams>(p, "writeClipboard"), s),
    windowAction: (p, s) => windowAction(assertParamsObject<WindowActionParams>(p, "windowAction"), s),
    captureDisplay: (p, s) => captureDisplay(p === undefined ? {} : assertParamsObject<CaptureDisplayParams>(p, "captureDisplay"), s),
  };

  function execute<C extends ComputerCommand>(command: C, options?: ComputerExecuteOptions): Promise<ComputerCommandResultMap[C["op"]]>;
  function execute(command: { op: string; params?: unknown }, options?: ComputerExecuteOptions): Promise<unknown>;
  async function execute(command: { op: string; params?: unknown }, options?: ComputerExecuteOptions): Promise<unknown> {
    assertArg(Boolean(command) && typeof command === "object" && isComputerCommandOp(command.op), `Unknown computer command op "${String((command as { op?: unknown } | undefined)?.op)}".`);
    try {
      return await commandHandlers[command.op]!(command.params, options?.signal);
    } catch (err) {
      if (isComputerError(err) && err.code === "invalid_argument" && !err.hint) {
        throw new ComputerError(err.code, err.message, schemaUsageHint(), err.details);
      }
      throw err;
    }
  }

  return {
    platform: provider.platform,
    capabilities, permissions, status, dispose,
    listApps, launchApp, listWindows, observe, wait,
    click, setValue, typeText, pressKey, hotkey, scroll,
    hover, drag, readClipboard, writeClipboard, windowAction, captureDisplay,
    execute,
  };
}

export function createComputerDriver(options: ComputerDriverOptions = {}): ComputerDriver {
  return createComputerDriverWithProvider(createBuiltinComputerProvider(options), {
    authorization: options.authorization,
  });
}
