import type {
  ClickParams, ComputerActionKind, ComputerActionResult, ComputerAppInfo, ComputerCapabilities,
  ComputerDriverOptions, ComputerPermissionState, ComputerPlatform, ComputerSnapshot,
  ComputerWindowInfo, HotkeyParams, LaunchAppParams, ListWindowsParams, ObserveParams,
  PressKeyParams, ScrollParams, SetValueParams, TypeTextParams,
} from "../contract.js";

export type ComputerProviderOptions = ComputerDriverOptions;

export interface ComputerProviderActionMap {
  click: ClickParams;
  setValue: SetValueParams;
  typeText: TypeTextParams;
  pressKey: PressKeyParams;
  hotkey: HotkeyParams;
  scroll: ScrollParams;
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
  dispose(): Promise<void>;
}
