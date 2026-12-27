import {
  COMPUTER_COMMAND_OPS,
  ComputerError,
  isComputerCommandOp,
  type ComputerCommandOp,
} from "./contract.js";

export type ComputerOp = ComputerCommandOp;
export type ComputerOpKind = "read" | "mutation";

export interface ComputerOperationSchema {
  op: ComputerOp;
  kind: ComputerOpKind;
  summary: string;
  returns: string;
  params: Readonly<Record<string, string>>;
  example?: Readonly<Record<string, unknown>>;
}

export interface ComputerSchemaDocument {
  version: 2;
  notes: readonly string[];
  operations: readonly ComputerOperationSchema[];
}

const APP_SELECTOR_PARAMS: Readonly<Record<string, string>> = {
  app: "string (required) — app name, bundleId, or pid:<n>",
  windowId: "string?",
  windowIndex: "int >= 0?",
};

const ACTION_COMMON_PARAMS: Readonly<Record<string, string>> = {
  ...APP_SELECTOR_PARAMS,
  restoreWindow: "boolean? — focus/restore window for synthetic foreground input",
  fullTree: "boolean? — return full tree instead of diff",
  noScreenshot: "boolean? — skip post-action screenshot",
  settleMs: "number 0..1000? — max dynamic UI settle wait before post-action snapshot",
};

const ELEMENT_TARGET_PARAMS: Readonly<Record<string, string>> = {
  elementToken: 'string? — "<snapshotId>:<index>" (legacy "s<snapshotId>:<index>" also accepted)',
  elementIndex: "int >= 0?",
  snapshotId: "string?",
};

const COORD_TARGET_PARAMS: Readonly<Record<string, string>> = {
  x: "number?",
  y: "number?",
  captureId: "string?",
  coordSpace: '"screenshot" | "screen"? — coordinate space when captureId is set (default "screenshot")',
};

const ACTION_RESULT_RETURN =
  "{ action, effect, delivery, route?, evidence?, committed?, verified?, snapshot: { id, app, window, treeText?, treeDiff?, elementCount, screenshot? } }";

const OPERATION_SCHEMA_TABLE: Readonly<Record<ComputerOp, Omit<ComputerOperationSchema, "op">>> = {
  capabilities: {
    kind: "read",
    summary: "Return static platform action, observation, and background capabilities.",
    returns: "{ platform, actions, observation, background }",
    params: {},
  },
  permissions: {
    kind: "read",
    summary: "Probe OS accessibility and screenshot permissions.",
    returns: "Array<{ id, granted, status, hint? }>",
    params: {},
  },
  status: {
    kind: "read",
    summary: "Return platform availability, permissions, capabilities, and helper path.",
    returns: "{ platform, available, permissions, capabilities, helperPath?, hint? }",
    params: {},
  },
  listApps: {
    kind: "read",
    summary: "List running desktop applications (id, name, pid, active).",
    returns: "Array<{ id, name, pid, bundleId?, active?, accessory? }>",
    params: {},
  },
  listWindows: {
    kind: "read",
    summary: "List windows belonging to a target application.",
    returns: "Array<{ id, index, title, appPid, bounds?, minimized?, focused? }>",
    params: { app: APP_SELECTOR_PARAMS.app! },
    example: { app: "Notes" },
  },
  launchApp: {
    kind: "mutation",
    summary: "Launch a desktop application by name, executable, or bundleId.",
    returns: "{ id, name, pid, bundleId?, active?, accessory? }",
    params: {
      app: "string (required) — app name, executable, or bundleId",
      activate: "boolean? (default true)",
    },
    example: { app: "Notes", activate: false },
  },
  observe: {
    kind: "read",
    summary: "Observe an application window's accessibility tree (with incremental diff) and optional screenshot.",
    returns: "{ id, app, window, treeText?, treeDiff?, elementCount, truncated?, screenshot?: { captureId?, path?, format, width?, height?, scale?, annotated?, error?, hint? } }",
    params: {
      ...APP_SELECTOR_PARAMS,
      fullTree: ACTION_COMMON_PARAMS.fullTree!,
      noScreenshot: "boolean? — omit screenshot capture (alias of textOnly)",
      query: "string? — case-insensitive substring tree filter",
      maxElements: "int >= 1?",
      elementIndex: "int >= 0? — inspect single subtree without changing baseline",
      textOnly: "boolean? — return accessibility tree only (omit screenshot)",
      displayOnly: "boolean? — observe without updating diff baseline",
      screenshotScale: "number > 0?",
      screenshotMaxEdge: "int >= 1?",
      screenshotFormat: '"png" | "jpeg"?',
      annotate: "boolean? (default false) — draw numbered Set-of-Mark (#index) boxes for interactive elements on screenshot",
    },
    example: { app: "Notes", noScreenshot: true, maxElements: 50 },
  },
  wait: {
    kind: "read",
    summary: "Poll until windowTitle, text, or enabled element condition holds for stableSamples.",
    returns: "{ matched: true, elapsedMs, snapshot: { id, app, window, treeText?, treeDiff?, elementCount } }",
    params: {
      ...APP_SELECTOR_PARAMS,
      text: "string? — substring in accessibility tree",
      enabled: "int | string? — enabled element index or matching line text",
      windowTitle: "string? — substring in window title",
      timeoutMs: "number > 0? (default 10000, max 120000)",
      pollIntervalMs: "number > 0? (default 200)",
      stableSamples: "int 1..5? (default 1)",
    },
    example: { app: "Notes", text: "Saved", timeoutMs: 5000 },
  },
  click: {
    kind: "mutation",
    summary: "Click an accessibility element (background when possible) or screen coordinates.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      ...ELEMENT_TARGET_PARAMS,
      ...COORD_TARGET_PARAMS,
      button: '"left" | "right" | "middle"?',
      clicks: "int >= 1?",
      axAction: '"press" | "showMenu" | "confirm" | "increment" | "decrement" | "pick" | "cancel" | "scrollToVisible"? — official macOS AX action',
    },
    example: { app: "Notes", elementToken: "mac-1:4" },
  },
  setValue: {
    kind: "mutation",
    summary: "Set an accessibility element's value directly with readback verification.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      ...ELEMENT_TARGET_PARAMS,
      value: "string (required)",
    },
    example: { app: "Notes", elementToken: "mac-1:2", value: "hello" },
  },
  typeText: {
    kind: "mutation",
    summary: "Type text into a target element or the focused window.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      ...ELEMENT_TARGET_PARAMS,
      text: "string (required)",
    },
    example: { app: "Notes", elementToken: "mac-1:2", text: "hello" },
  },
  pressKey: {
    kind: "mutation",
    summary: "Press a single key or key chord in the target application.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      key: "string (required, e.g. Enter, Tab, cmd+s)",
      allowSystemShortcut: "boolean? — allow blocked OS shortcuts",
    },
    example: { app: "Notes", key: "Enter" },
  },
  hotkey: {
    kind: "mutation",
    summary: "Send a keyboard shortcut chord to the target application.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      key: "string (required, e.g. cmd+s, ctrl+shift+p)",
      allowSystemShortcut: "boolean? — allow blocked OS shortcuts",
    },
    example: { app: "Notes", key: "cmd+s" },
  },
  scroll: {
    kind: "mutation",
    summary: "Scroll a window or element directionally.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      ...ELEMENT_TARGET_PARAMS,
      ...COORD_TARGET_PARAMS,
      direction: '"up" | "down" | "left" | "right" (required)',
      amount: "number >= 1?",
    },
    example: { app: "Notes", direction: "down", amount: 3 },
  },
  hover: {
    kind: "mutation",
    summary: "Move cursor over an element or coordinates, wait for tooltip/menu render, snapshot, and restore cursor/window.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      ...ELEMENT_TARGET_PARAMS,
      x: "number? — horizontal coordinate (requires captureId)",
      y: "number? — vertical coordinate (requires captureId)",
      captureId: "string? — required when using x/y coordinates",
      coordSpace: COORD_TARGET_PARAMS.coordSpace!,
      waitMs: "number 0..3000? (default 100) — settle delay before snapshot",
      textOnly: "boolean? — alias for noScreenshot (skip post-action screenshot)",
    },
    example: { app: "Notes", elementToken: "mac-1:4", waitMs: 150, restoreWindow: true },
  },
  drag: {
    kind: "mutation",
    summary: "Drag from a start element/coordinate to an end element/coordinate with smooth interpolation.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...ACTION_COMMON_PARAMS,
      fromElementToken: 'string? — "<snapshotId>:<index>" start element',
      fromElementIndex: "int >= 0? — start element index",
      fromSnapshotId: "string? — start snapshotId",
      fromX: "number? — start X coordinate (requires captureId)",
      fromY: "number? — start Y coordinate (requires captureId)",
      toElementToken: 'string? — "<snapshotId>:<index>" end element',
      toElementIndex: "int >= 0? — end element index",
      toSnapshotId: "string? — end snapshotId",
      toX: "number? — end X coordinate (requires captureId)",
      toY: "number? — end Y coordinate (requires captureId)",
      snapshotId: "string? — shared snapshotId for element indices",
      captureId: "string? — required when using fromX/fromY or toX/toY",
      coordSpace: COORD_TARGET_PARAMS.coordSpace!,
      button: '"left" | "right"? (default "left")',
      steps: "int 2..30? (default 10)",
      durationMs: "number 50..3000? (default 250)",
      textOnly: "boolean? — alias for noScreenshot (skip post-action screenshot)",
    },
    example: { app: "Notes", fromElementToken: "mac-1:2", toElementToken: "mac-1:5", restoreWindow: true },
  },
  readClipboard: {
    kind: "read",
    summary: "Read system clipboard text (refuses concealed/password-manager clipboard data).",
    returns: "{ ok: true, text, length, truncated, empty }",
    params: {
      maxChars: "int 1..65536? (default 16384)",
    },
    example: { maxChars: 4096 },
  },
  writeClipboard: {
    kind: "mutation",
    summary: "Write text to the system clipboard without echoing its content back.",
    returns: "{ ok: true, length }",
    params: {
      text: "string (required, max 196608 chars, no NUL bytes)",
    },
    example: { text: "hello" },
  },
  windowAction: {
    kind: "mutation",
    summary: "Move, resize, minimize, maximize, restore, or close a target application window.",
    returns: ACTION_RESULT_RETURN,
    params: {
      ...APP_SELECTOR_PARAMS,
      action: '"move" | "resize" | "minimize" | "maximize" | "restore" | "close" (required)',
      x: "number? — required for move",
      y: "number? — required for move",
      width: "number >= 50? — required for resize",
      height: "number >= 50? — required for resize",
      allowClose: 'boolean? — required true for action "close"',
      fullTree: ACTION_COMMON_PARAMS.fullTree!,
      noScreenshot: ACTION_COMMON_PARAMS.noScreenshot!,
      textOnly: "boolean? — alias for noScreenshot (skip post-action screenshot)",
    },
    example: { app: "Notes", action: "resize", width: 900, height: 600 },
  },
  captureDisplay: {
    kind: "read",
    summary: "Capture a full-screen screenshot of a display (desktop-level read snapshot; refuses if a blocked password manager or OS security prompt is visible).",
    returns: "{ ok: true, displays: Array<{ index, id, x?, y?, width, height, scale, isPrimary }>, displayIndex, screenshot: { captureId?, path, format, width?, height?, scale?, bytes?, sha256? } }",
    params: {
      displayIndex: "int >= 0? (default 0, primary display)",
      format: '"png" | "jpeg"? (default "png")',
      maxEdge: "int >= 1? (default 1280)",
      scale: "number > 0?",
    },
    example: { displayIndex: 0, format: "png", maxEdge: 1280 },
  },
};

export const COMPUTER_OPERATION_SCHEMAS: readonly ComputerOperationSchema[] = COMPUTER_COMMAND_OPS.map((op) => ({
  op,
  ...OPERATION_SCHEMA_TABLE[op],
}));

export function isKnownComputerOp(op: string): op is ComputerOp {
  return isComputerCommandOp(op);
}

export function isComputerMutationOp(op: string): boolean {
  return isKnownComputerOp(op) && OPERATION_SCHEMA_TABLE[op].kind === "mutation";
}

export function describeComputerSchema(): ComputerSchemaDocument;
export function describeComputerSchema(op: string): ComputerOperationSchema;
export function describeComputerSchema(op?: string): ComputerSchemaDocument | ComputerOperationSchema;
export function describeComputerSchema(op?: string): ComputerSchemaDocument | ComputerOperationSchema {
  if (op === undefined) {
    return {
      version: 2,
      notes: [
        "Coordinates with `captureId` are mapped from screenshot image pixels to OS screen space automatically (pass `coordSpace: \"screen\"` for raw OS screen coordinates).",
        "Element actions attempt official background `AXScrollToVisible` / semantic AX actions before falling back to foreground input.",
      ],
      operations: COMPUTER_OPERATION_SCHEMAS,
    };
  }
  const key = op.trim();
  if (!isKnownComputerOp(key)) {
    throw new ComputerError(
      "unsupported_operation",
      `Unknown computer operation "${op}".`,
      `Supported operations: ${COMPUTER_COMMAND_OPS.join(", ")}.`,
    );
  }
  return { op: key, ...OPERATION_SCHEMA_TABLE[key] };
}
