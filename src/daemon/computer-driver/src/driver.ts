import {
  ComputerError, isComputerCommandOp, isComputerError, parseElementToken,
  type AppSelector, type CaptureDisplayParams, type ClickParams, type ComputerActionKind,
  type ComputerActionResult, type ComputerAppInfo, type ComputerAuthorizationContext,
  type ComputerAuthorizationHost, type ComputerBatchResult, type ComputerBatchStepError,
  type ComputerBatchStepResult, type ComputerCapabilities, type ComputerClipboardReadResult,
  type ComputerClipboardWriteResult, type ComputerCommand, type ComputerCommandOp,
  type ComputerCommandResultMap, type ComputerDisplayCaptureResult, type ComputerDriver,
  type ComputerDriverOptions, type ComputerPermissionState, type ComputerSnapshot,
  type ComputerStatusResult, type ComputerWaitResult, type ComputerWindowInfo, type DragParams,
  type ElementTargetParams, type ExecuteBatchOptions, type HotkeyParams, type HoverParams,
  type LaunchAppParams, type ListWindowsParams, type ObserveParams, type PressKeyParams,
  type ReadClipboardParams, type ScrollParams, type SetValueParams, type TypeTextParams,
  type WaitParams, type WindowActionParams, type WriteClipboardParams,
} from "./contract.js";
import { createBuiltinComputerProvider } from "./providers/registry.js";
import type { ComputerProvider, ComputerProviderActionMap } from "./providers/types.js";
import { assertAppAllowed, assertKeyComboAllowed, assertPointInsideBounds } from "./safety.js";
import { COMPUTER_BATCH_MAX_STEPS, isKnownComputerOp } from "./schema.js";
import { ComputerTreeBaselines, DEFAULT_BASELINE_MAX_WINDOWS, filterTreeText, parseTreeLines } from "./tree.js";

export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
export const MAX_WAIT_TIMEOUT_MS = 120_000;
export const DEFAULT_WAIT_POLL_INTERVAL_MS = 200;

const VALID_SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const VALID_CLICK_BUTTONS = new Set(["left", "right", "middle"]);
const VALID_DRAG_BUTTONS = new Set(["left", "right"]);
const VALID_WINDOW_ACTIONS = new Set(["move", "resize", "minimize", "maximize", "restore", "close"]);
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
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.startsWith("_")) out[key] = stripReservedKeys(entry);
  }
  return out;
}

function assertParamsObject<T>(value: unknown, op: string): T {
  assertArg(Boolean(value) && typeof value === "object" && !Array.isArray(value), `Command "${op}" requires a params object.`);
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
  const maxSelectorEntries = maxWindows * 2;
  const baselines = new ComputerTreeBaselines({ maxWindows, ttlMs: options.baselineTtlMs, now });
  const windowKeyBySelector = new Map<string, string>();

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
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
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
    opts: { fullTree?: boolean; query?: string; maxElements?: number; displayOnly?: boolean; subtreeIndex?: number } = {},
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
    let diff: string | undefined;
    if (!opts.displayOnly && opts.subtreeIndex === undefined) {
      diff = baselines.update(windowKey, rawTreeText, {
        fullTree: opts.fullTree === true || hasFilter,
        snapshotId: normalized.id,
        captureId,
        captureBounds: normalized.window.bounds,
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

  const assertCaptureCoordsContained = (
    selector: AppSelector,
    captureId: string | undefined,
    coords: ReadonlyArray<readonly [number | undefined, number | undefined, string]>,
  ): void => {
    if (captureId === undefined) return;
    const windowKey = windowKeyBySelector.get(selectorKey(selector));
    const bounds = windowKey !== undefined ? baselines.getLatestCaptureBounds(windowKey) : undefined;
    if (!bounds) return;
    for (const [x, y, label] of coords) {
      if (x !== undefined && y !== undefined) {
        assertPointInsideBounds(x, y, bounds, label);
      }
    }
  };

  const runAction = <K extends ComputerActionKind>(
    kind: K,
    params: ComputerProviderActionMap[K],
    target: ResolvedElementTarget = {},
  ): Promise<ComputerActionResult> => {
    const meta = params as AppSelector & {
      fullTree?: boolean;
      captureId?: string;
      key?: string;
      allowSystemShortcut?: boolean;
      x?: number;
      y?: number;
    };
    assertAppTarget(meta.app);
    return enqueue(async () => {
      await assertPidSelectorAllowed(meta.app);
      assertFreshness(meta, target.snapshotId, meta.captureId);
      assertCaptureCoordsContained(meta, meta.captureId, [[meta.x, meta.y, `${kind} coordinate`]]);
      await authorize({
        operation: kind,
        app: meta.app,
        ...omitUndefined({
          windowId: meta.windowId, windowIndex: meta.windowIndex, elementIndex: target.elementIndex,
          snapshotId: target.snapshotId, captureId: meta.captureId, key: meta.key, allowSystemShortcut: meta.allowSystemShortcut,
        }),
      });
      const result = await provider.action(kind, { ...params, ...target } as ComputerProviderActionMap[K]);
      return { ...result, snapshot: finalizeSnapshot(meta, result.snapshot, { fullTree: meta.fullTree }) };
    });
  };

  const capabilities = (): ComputerCapabilities => provider.capabilities();
  const permissions = (): Promise<ComputerPermissionState[]> => enqueue(() => provider.permissions());
  const listApps = (): Promise<ComputerAppInfo[]> => enqueue(() => provider.listApps());
  const status = (): Promise<ComputerStatusResult> =>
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
    });

  const launchApp = async (params: LaunchAppParams): Promise<ComputerAppInfo> => {
    assertAppTarget(params.app);
    assertArg(!/\p{Cc}/u.test(params.app), '"app" must not contain control characters or NUL bytes.');
    return enqueue(async () => {
      await authorize({ operation: "launchApp", app: params.app });
      const app = await provider.launchApp(params);
      assertAppAllowed(app);
      return app;
    });
  };

  const listWindows = async (params: ListWindowsParams): Promise<ComputerWindowInfo[]> => {
    assertAppTarget(params.app);
    return enqueue(async () => {
      await assertPidSelectorAllowed(params.app);
      await authorize({ operation: "listWindows", app: params.app });
      return provider.listWindows(params);
    });
  };

  const observe = async (params: ObserveParams): Promise<ComputerSnapshot> => {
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
      const snapshot = await provider.getAppState(providerParams);
      return finalizeSnapshot(params, snapshot, {
        fullTree: params.fullTree, query: params.query, maxElements: params.maxElements,
        displayOnly: params.displayOnly, subtreeIndex: params.elementIndex,
      });
    });
  };

  const click = async (params: ClickParams): Promise<ComputerActionResult> => {
    const target = resolveElementTarget(params);
    const hasCoords = params.x !== undefined || params.y !== undefined;
    assertArg(target.elementIndex !== undefined || hasCoords, "click requires elementIndex, elementToken, or both x and y coordinates.");
    if (hasCoords) assertCoordPair(params.x, params.y);
    assertArg(params.clicks === undefined || (Number.isInteger(params.clicks) && params.clicks >= 1), "clicks must be a positive integer.");
    assertArg(params.button === undefined || VALID_CLICK_BUTTONS.has(params.button), `Invalid click button "${String(params.button)}".`);
    return runAction("click", params, target);
  };

  const setValue = async (params: SetValueParams): Promise<ComputerActionResult> => {
    const target = resolveElementTarget(params);
    assertArg(target.elementIndex !== undefined, "setValue requires elementIndex or elementToken.");
    assertArg(typeof params.value === "string", "value must be a string.");
    return runAction("setValue", params, target);
  };

  const typeText = async (params: TypeTextParams): Promise<ComputerActionResult> => {
    assertArg(typeof params.text === "string", "text must be a string.");
    return runAction("typeText", params, resolveElementTarget(params));
  };

  const runKeyAction = (kind: "pressKey" | "hotkey") => async (params: PressKeyParams): Promise<ComputerActionResult> => {
    assertArg(typeof params.key === "string" && params.key.trim().length > 0, '"key" must be a non-empty string.');
    const canonicalKey = assertKeyComboAllowed(params.key, { platform: provider.platform, allowSystemShortcut: params.allowSystemShortcut });
    return runAction(kind, { ...params, key: canonicalKey });
  };
  const pressKey = runKeyAction("pressKey");
  const hotkey: (params: HotkeyParams) => Promise<ComputerActionResult> = runKeyAction("hotkey");

  const scroll = async (params: ScrollParams): Promise<ComputerActionResult> => {
    assertArg(VALID_SCROLL_DIRECTIONS.has(params.direction), `Invalid scroll direction "${String(params.direction)}".`);
    if (params.x !== undefined || params.y !== undefined) assertCoordPair(params.x, params.y);
    assertArg(params.amount === undefined || (typeof params.amount === "number" && Number.isFinite(params.amount) && params.amount >= 1), "amount must be a finite number >= 1.");
    return runAction("scroll", params, resolveElementTarget(params));
  };

  const hover = async (params: HoverParams): Promise<ComputerActionResult> => {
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
    return runAction("hover", providerParams, target);
  };

  const drag = async (params: DragParams): Promise<ComputerActionResult> => {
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
    return enqueue(async () => {
      await assertPidSelectorAllowed(params.app);
      if (fromTarget.snapshotId !== undefined) assertFreshness(params, fromTarget.snapshotId, undefined);
      if (toTarget.snapshotId !== undefined) assertFreshness(params, toTarget.snapshotId, undefined);
      if (params.captureId !== undefined) {
        assertFreshness(params, undefined, params.captureId);
        assertCaptureCoordsContained(params, params.captureId, [
          [params.fromX, params.fromY, "Drag start coordinate"],
          [params.toX, params.toY, "Drag end coordinate"],
        ]);
      }
      await authorize({
        operation: "drag",
        app: params.app,
        ...omitUndefined({
          windowId: params.windowId, windowIndex: params.windowIndex,
          elementIndex: fromTarget.elementIndex, snapshotId: fromTarget.snapshotId ?? toTarget.snapshotId,
          captureId: params.captureId,
        }),
      });
      const result = await provider.action("drag", providerParams);
      return { ...result, snapshot: finalizeSnapshot(params, result.snapshot, { fullTree: params.fullTree }) };
    });
  };

  const readClipboard = async (params: ReadClipboardParams = {}): Promise<ComputerClipboardReadResult> => {
    assertArg(params.maxChars === undefined || (Number.isInteger(params.maxChars) && params.maxChars >= 1), "maxChars must be a positive integer.");
    const maxChars = Math.min(MAX_CLIPBOARD_READ_CHARS, params.maxChars ?? DEFAULT_CLIPBOARD_MAX_CHARS);
    return enqueue(async () => {
      await authorize({ operation: "readClipboard", app: "" });
      const res = await provider.readClipboard({ maxChars });
      const text = res.text.length > maxChars ? res.text.slice(0, maxChars) : res.text;
      return {
        ok: true,
        text,
        length: res.length,
        truncated: res.truncated || res.text.length > maxChars,
        empty: res.length === 0,
      };
    });
  };

  const writeClipboard = async (params: WriteClipboardParams): Promise<ComputerClipboardWriteResult> => {
    assertArg(typeof params.text === "string", "text must be a string.");
    assertArg(!params.text.includes("\0"), "Clipboard text must not contain NUL bytes.");
    assertArg(params.text.length <= MAX_CLIPBOARD_WRITE_CHARS, `Clipboard text exceeds maximum length of ${MAX_CLIPBOARD_WRITE_CHARS} characters.`);
    return enqueue(async () => {
      await authorize({ operation: "writeClipboard", app: "" });
      const res = await provider.writeClipboard({ text: params.text });
      return { ok: true, length: res.length };
    });
  };

  const windowAction = async (params: WindowActionParams): Promise<ComputerActionResult> => {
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
        }),
      };
    });
  };

  const wait = async (params: WaitParams): Promise<ComputerWaitResult> => {
    assertAppTarget(params.app);
    assertArg(params.text !== undefined || params.enabled !== undefined || params.windowTitle !== undefined, "wait requires at least one condition: text, enabled, or windowTitle.");
    const timeoutMs = Math.min(assertPositiveFinite(params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, "timeoutMs"), MAX_WAIT_TIMEOUT_MS);
    const pollIntervalMs = assertPositiveFinite(params.pollIntervalMs ?? DEFAULT_WAIT_POLL_INTERVAL_MS, "pollIntervalMs");
    const stableSamples = params.stableSamples ?? 1;
    assertArg(Number.isInteger(stableSamples) && stableSamples >= 1 && stableSamples <= 5, "stableSamples must be an integer between 1 and 5.");

    return enqueue(async () => {
      await assertPidSelectorAllowed(params.app);
      await authorize({ operation: "wait", app: params.app, ...omitUndefined({ windowId: params.windowId, windowIndex: params.windowIndex }) });
      const startedAt = now();
      const deadline = startedAt + timeoutMs;
      let consecutiveMatches = 0;

      while (true) {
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
        const remaining = deadline - now();
        if (remaining <= 0) {
          const detail = [
            params.windowTitle !== undefined ? `windowTitle="${params.windowTitle}"` : "",
            params.text !== undefined ? `text="${params.text}"` : "",
            params.enabled !== undefined ? `enabled=${JSON.stringify(params.enabled)}` : "",
          ].filter(Boolean).join(", ");
          throw new ComputerError("wait_timeout", `Timed out after ${timeoutMs}ms waiting for ${detail} in "${params.app}".`);
        }
        await sleep(Math.min(pollIntervalMs, remaining));
      }
    });
  };

  const captureDisplay = async (params: CaptureDisplayParams = {}): Promise<ComputerDisplayCaptureResult> => {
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
      return provider.captureDisplay(params);
    });
  };

  const dispose = (): Promise<void> => {
    baselines.clear();
    windowKeyBySelector.clear();
    return enqueue(() => provider.dispose());
  };

  const commandHandlers: Readonly<Record<string, (params: unknown) => unknown>> = {
    capabilities: () => capabilities(),
    permissions: () => permissions(),
    status: () => status(),
    listApps: () => listApps(),
    launchApp: (p) => launchApp(assertParamsObject<LaunchAppParams>(p, "launchApp")),
    listWindows: (p) => listWindows(assertParamsObject<ListWindowsParams>(p, "listWindows")),
    observe: (p) => observe(assertParamsObject<ObserveParams>(p, "observe")),
    wait: (p) => wait(assertParamsObject<WaitParams>(p, "wait")),
    click: (p) => click(assertParamsObject<ClickParams>(p, "click")),
    setValue: (p) => setValue(assertParamsObject<SetValueParams>(p, "setValue")),
    typeText: (p) => typeText(assertParamsObject<TypeTextParams>(p, "typeText")),
    pressKey: (p) => pressKey(assertParamsObject<PressKeyParams>(p, "pressKey")),
    hotkey: (p) => hotkey(assertParamsObject<HotkeyParams>(p, "hotkey")),
    scroll: (p) => scroll(assertParamsObject<ScrollParams>(p, "scroll")),
    hover: (p) => hover(assertParamsObject<HoverParams>(p, "hover")),
    drag: (p) => drag(assertParamsObject<DragParams>(p, "drag")),
    readClipboard: (p) => readClipboard(p === undefined ? {} : assertParamsObject<ReadClipboardParams>(p, "readClipboard")),
    writeClipboard: (p) => writeClipboard(assertParamsObject<WriteClipboardParams>(p, "writeClipboard")),
    windowAction: (p) => windowAction(assertParamsObject<WindowActionParams>(p, "windowAction")),
    captureDisplay: (p) => captureDisplay(p === undefined ? {} : assertParamsObject<CaptureDisplayParams>(p, "captureDisplay")),
  };

  function execute<C extends ComputerCommand>(command: C): Promise<ComputerCommandResultMap[C["op"]]>;
  function execute(command: { op: string; params?: unknown }): Promise<unknown>;
  async function execute(command: { op: string; params?: unknown }): Promise<unknown> {
    assertArg(Boolean(command) && typeof command === "object" && isComputerCommandOp(command.op), `Unknown computer command op "${String((command as { op?: unknown } | undefined)?.op)}".`);
    return commandHandlers[command.op]!(command.params);
  }

  async function executeBatch(
    commands: readonly (ComputerCommand | { op: string; params?: unknown })[],
    batchOptions: ExecuteBatchOptions = {},
  ): Promise<ComputerBatchResult> {
    const maxSteps = batchOptions.maxSteps ?? COMPUTER_BATCH_MAX_STEPS;
    assertArg(Number.isInteger(maxSteps) && maxSteps >= 1, "maxSteps must be a positive integer.");
    assertArg(Array.isArray(commands) && commands.length >= 1, "Batch commands must be a non-empty array.");
    assertArg(commands.length <= maxSteps, `Batch exceeds maximum of ${maxSteps} steps (received ${commands.length}).`);

    const normalized: Array<{ op: ComputerCommandOp; params?: unknown }> = [];
    for (let i = 0; i < commands.length; i += 1) {
      const step = commands[i] as unknown;
      assertArg(Boolean(step) && typeof step === "object" && !Array.isArray(step), `Batch step ${i} must be an object with an "op" string.`);
      const record = step as { op?: unknown; params?: unknown };
      const op = typeof record.op === "string" ? record.op.trim() : "";
      assertArg(op.length > 0, `Batch step ${i} requires a non-empty string "op".`);
      if (!isKnownComputerOp(op)) {
        throw new ComputerError(
          "unsupported_operation",
          `Unknown computer operation "${op}" at batch step ${i}.`,
          "Run `alook computer schema` to list supported operations.",
        );
      }
      normalized.push(record.params !== undefined ? { op, params: record.params } : { op });
    }

    const steps: ComputerBatchStepResult[] = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const step = normalized[i]!;
      try {
        const result = await execute(step);
        steps.push({ index: i, op: step.op, ok: true, result });
      } catch (err) {
        const stepError: ComputerBatchStepError = isComputerError(err)
          ? {
              code: err.code,
              message: err.message,
              ...omitUndefined({ hint: err.hint, details: err.details }),
            }
          : {
              code: "accessibility_error",
              message: err instanceof Error && err.message.trim() ? err.message : "Computer batch step failed.",
            };
        steps.push({ index: i, op: step.op, ok: false, error: stepError });
        return {
          ok: false,
          completed: i,
          total: normalized.length,
          stoppedAt: i,
          error: stepError,
          steps,
        };
      }
    }

    return {
      ok: true,
      completed: normalized.length,
      total: normalized.length,
      steps,
    };
  }

  return {
    platform: provider.platform,
    capabilities, permissions, status, dispose,
    listApps, launchApp, listWindows, observe, wait,
    click, setValue, typeText, pressKey, hotkey, scroll,
    hover, drag, readClipboard, writeClipboard, windowAction, captureDisplay,
    execute, executeBatch,
  };
}

export function createComputerDriver(options: ComputerDriverOptions = {}): ComputerDriver {
  return createComputerDriverWithProvider(createBuiltinComputerProvider(options), {
    authorization: options.authorization,
  });
}
