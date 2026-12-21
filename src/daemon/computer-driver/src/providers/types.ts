import type {
  CaptureDisplayParams, ClickParams, ComputerActionKind, ComputerActionResult, ComputerAppInfo,
  ComputerCapabilities, ComputerClipboardReadResult, ComputerClipboardWriteResult,
  ComputerDisplayCaptureResult, ComputerDriverOptions, ComputerPermissionState, ComputerPlatform,
  ComputerSnapshot, ComputerWindowInfo, DragParams, HotkeyParams, HoverParams, LaunchAppParams,
  ListWindowsParams, ObserveParams, PressKeyParams, ReadClipboardParams, ScrollParams,
  SetValueParams, TypeTextParams, WindowActionParams, WriteClipboardParams,
} from "../contract.js";

export type ComputerProviderOptions = ComputerDriverOptions;

export interface ComputerProviderActionMap {
  click: ClickParams;
  setValue: SetValueParams;
  typeText: TypeTextParams;
  pressKey: PressKeyParams;
  hotkey: HotkeyParams;
  scroll: ScrollParams;
  hover: HoverParams;
  drag: DragParams;
  windowAction: WindowActionParams;
}

export interface ComputerProvider {
  readonly platform: ComputerPlatform;
  capabilities(): ComputerCapabilities;
  permissions(): Promise<ComputerPermissionState[]>;
  helperPath?(): string | undefined;
  listApps(): Promise<ComputerAppInfo[]>;
  launchApp(params: LaunchAppParams): Promise<ComputerAppInfo>;
  listWindows(params: ListWindowsParams): Promise<ComputerWindowInfo[]>;
  getAppState(params: ObserveParams): Promise<ComputerSnapshot>;
  action<K extends ComputerActionKind>(kind: K, params: ComputerProviderActionMap[K]): Promise<ComputerActionResult>;
  readClipboard(params?: ReadClipboardParams): Promise<ComputerClipboardReadResult>;
  writeClipboard(params: WriteClipboardParams): Promise<ComputerClipboardWriteResult>;
  captureDisplay(params?: CaptureDisplayParams): Promise<ComputerDisplayCaptureResult>;
  dispose(): Promise<void>;
}
