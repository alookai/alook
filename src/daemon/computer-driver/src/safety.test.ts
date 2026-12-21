import { describe, expect, it } from "vitest";
import { ComputerError } from "./contract.js";
import {
  assertAppAllowed,
  assertKeyComboAllowed,
  assertNotSecurityPrompt,
  assertPointInsideBounds,
  isBlockedApp,
  isBlockedSystemShortcut,
  isPointInsideBounds,
  isSecurityPromptApp,
  maskSensitiveValue,
  normalizeKeyCombo,
  REDACTED_VALUE,
} from "./safety.js";

describe("safety guards", () => {
  describe("blocked OS security and authorization prompts", () => {
    it.each([
      "SecurityAgent",
      "com.apple.SecurityAgent",
      "universalAccessAuthWarn",
      "com.apple.universalAccessAuthWarn",
      "coreautha",
      "CoreAuthUI",
      "com.apple.LocalAuthentication.UIAgent",
      "CoreServicesUIAgent",
      "com.apple.CoreServicesUIAgent",
      "CoreLocationAgent",
      "com.apple.CoreLocationAgent",
      "UserNotificationCenter",
      "com.apple.UserNotificationCenter",
      "CredentialUIBroker",
      "ConsentUI",
      "consent.exe",
      "polkit",
      "polkit-gnome-authentication-agent",
      "polkit-kde-authentication-agent",
      "hyprpolkitagent",
      "pinentry",
      "ssh-askpass",
    ])("hard-blocks %s with security_prompt_blocked", (target) => {
      expect(isSecurityPromptApp(target)).toBe(true);
      try {
        assertNotSecurityPrompt(target);
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ComputerError);
        expect((err as ComputerError).code).toBe("security_prompt_blocked");
      }
    });

    it("hard-blocks security prompts obfuscated with Unicode Cc/Cf chars via assertAppAllowed", () => {
      expect(() => assertAppAllowed("Sec\u200BurityAgent")).toThrow(ComputerError);
      try {
        assertAppAllowed({ name: "Prompt", bundleId: "com.apple.\u200ESecurityAgent" });
      } catch (err) {
        expect((err as ComputerError).code).toBe("security_prompt_blocked");
      }
    });
  });

  describe("blocked credential managers", () => {
    it.each([
      "1Password",
      "1Password 8",
      "com.1password.1password",
      "com.agilebits.onepassword7",
      "Bitwarden",
      "Dashlane",
      "LastPass",
      "NordPass",
      "Proton Pass",
      "ch.proton.pass",
      "KeePassXC",
      "Enpass",
      "Keeper",
      "Strongbox",
      "RoboForm",
      "Seahorse",
      "KWallet",
      "Passwords",
      "Passwords.app",
      "/System/Applications/Passwords.app",
      "/System/Applications/Passwords.app/",
      "com.apple.Passwords",
      "Keychain Access",
      "com.apple.keychainaccess",
    ])("blocks %s", (target) => {
      expect(isBlockedApp(target)).toBe(true);
      expect(() => assertAppAllowed(target)).toThrow(ComputerError);
      try {
        assertAppAllowed(target);
      } catch (err) {
        expect(err).toBeInstanceOf(ComputerError);
        expect((err as ComputerError).code).toBe("app_blocked");
      }
    });

    it("blocks apps obfuscated with Unicode Cc/Cf control and format characters", () => {
      expect(isBlockedApp("1\u200BPass\u200Dword")).toBe(true);
      expect(isBlockedApp({ name: "Utility", bundleId: "com.apple.\u200Ekeychainaccess" })).toBe(true);
      expect(isBlockedApp("Key\u0007chain Access")).toBe(true);
    });

    it("allows ordinary desktop apps", () => {
      expect(isBlockedApp("Notes")).toBe(false);
      expect(isBlockedApp({ name: "Safari", bundleId: "com.apple.Safari", id: "app-1" })).toBe(false);
      expect(() => assertAppAllowed("Visual Studio Code")).not.toThrow();
    });
  });

  describe("blocked system shortcuts", () => {
    it.each([
      ["Cmd+Q", "macos"],
      ["Command+Q", "macos"],
      ["Shift+Cmd+Q", "macos"],
      ["Ctrl+Cmd+Q", "macos"],
      ["Cmd+Opt+Shift+Q", "macos"],
      ["Q+Cmd", "macos"],
      ["F4+Alt", "windows"],
      ["Ctrl+Alt+Shift+Del", "windows"],
      ["Opt+Cmd+Esc", "macos"],
      ["Option+Command+Escape", "macos"],
      ["Alt+F4", "windows"],
      ["Win+L", "windows"],
      ["Ctrl+Alt+Del", "windows"],
      ["Control+Alt+Delete", "windows"],
      ["Ctrl+Alt+Backspace", "linux"],
      ["Ctrl+Alt+F1", "linux"],
      ["Ctrl+Alt+F12", "linux"],
      ["Super+L", "linux"],
      ["Ctrl+Q", "linux"],
      ["CmdOrCtrl+Q", "macos"],
      ["CmdOrCtrl+Q", "linux"],
    ] as const)("blocks %s on %s", (combo, platform) => {
      expect(isBlockedSystemShortcut(combo, platform)).toBe(true);
      try {
        assertKeyComboAllowed(combo, { platform });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ComputerError);
        expect((err as ComputerError).code).toBe("system_shortcut_blocked");
        expect((err as ComputerError).hint).toContain('"allowSystemShortcut": true');
        expect((err as ComputerError).hint).not.toContain("--allow-system-shortcut");
      }
    });

    it("strips Unicode Cc/Cf characters before checking shortcuts", () => {
      expect(normalizeKeyCombo("C\u200Bmd+\u200DQ", "macos")).toBe("meta+q");
      expect(isBlockedSystemShortcut("C\u200Bmd+\u200DQ", "macos")).toBe(true);
      expect(isBlockedSystemShortcut("Alt+\u0000F4", "windows")).toBe(true);
    });

    it("permits non-destructive shortcuts and honors platform boundaries", () => {
      expect(isBlockedSystemShortcut("Cmd+C", "macos")).toBe(false);
      expect(isBlockedSystemShortcut("Ctrl+Q", "macos")).toBe(false);
      expect(isBlockedSystemShortcut("CmdOrCtrl+Q", "windows")).toBe(false);
      expect(isBlockedSystemShortcut("Enter", "linux")).toBe(false);
    });

    it("rejects malformed empty-segment or duplicate-plus combos and allows literal + / - / _ / Cmd++ / Cmd+-", () => {
      for (const bad of ["+Cmd+Q", "Cmd++Q", "Cmd+", "++", "Cmd+A+B", "---", "Cmd+---"]) {
        expect(() => normalizeKeyCombo(bad, "macos")).toThrow(ComputerError);
        expect(() => assertKeyComboAllowed(bad, { platform: "macos" })).toThrow(ComputerError);
      }
      expect(normalizeKeyCombo("+", "macos")).toBe("+");
      expect(normalizeKeyCombo("Cmd++", "macos")).toBe("meta++");
      expect(assertKeyComboAllowed("Cmd++", { platform: "macos" })).toBe("meta++");
      expect(normalizeKeyCombo("-", "macos")).toBe("-");
      expect(normalizeKeyCombo("Cmd+-", "macos")).toBe("meta+-");
      expect(normalizeKeyCombo("Ctrl+-", "linux")).toBe("ctrl+-");
      expect(normalizeKeyCombo("_", "macos")).toBe("_");
      expect(assertKeyComboAllowed("Cmd+-", { platform: "macos" })).toBe("meta+-");
      expect(assertKeyComboAllowed("Ctrl+-", { platform: "windows" })).toBe("ctrl+-");
      expect(isBlockedSystemShortcut("Cmd+Shift+L", "macos")).toBe(false);
    });

    it("allows blocked shortcuts only when allowSystemShortcut is explicitly true", () => {
      expect(() => assertKeyComboAllowed("Cmd+Q", { platform: "macos", allowSystemShortcut: true })).not.toThrow();
      expect(() => assertKeyComboAllowed("Alt+F4", { platform: "windows", allowSystemShortcut: false })).toThrow();
    });
  });

  describe("sensitive value redaction", () => {
    it("redacts sensitive values and preserves non-sensitive values", () => {
      expect(maskSensitiveValue(true, "hunter2")).toBe(REDACTED_VALUE);
      expect(maskSensitiveValue(true, undefined)).toBe(REDACTED_VALUE);
      expect(maskSensitiveValue(false, "public")).toBe("public");
      expect(maskSensitiveValue(false, undefined)).toBeUndefined();
    });
  });

  describe("window bounds containment", () => {
    const bounds = { x: 100, y: 200, width: 400, height: 300 };

    it("accepts coordinates strictly inside [x, x+width) x [y, y+height)", () => {
      expect(isPointInsideBounds(100, 200, bounds)).toBe(true);
      expect(isPointInsideBounds(499, 499, bounds)).toBe(true);
      expect(isPointInsideBounds(250, 350, bounds)).toBe(true);
      expect(() => assertPointInsideBounds(250, 350, bounds)).not.toThrow();
    });

    it("rejects out-of-bounds, exclusive-edge, non-finite, and zero-area bounds", () => {
      for (const [x, y] of [
        [99, 200],
        [100, 199],
        [500, 350],
        [250, 500],
        [Number.NaN, 250],
        [250, Number.POSITIVE_INFINITY],
      ] as const) {
        expect(isPointInsideBounds(x, y, bounds)).toBe(false);
        expect(() => assertPointInsideBounds(x, y, bounds, "Click coordinate")).toThrow(ComputerError);
        try {
          assertPointInsideBounds(x, y, bounds, "Click coordinate");
        } catch (err) {
          expect(err).toMatchObject({
            code: "invalid_argument",
            details: { reason: "coordinate_out_of_bounds", x, y, bounds },
          });
        }
      }
      expect(isPointInsideBounds(100, 200, { x: 100, y: 200, width: 0, height: 300 })).toBe(false);
      expect(isPointInsideBounds(100, 200, { x: 100, y: 200, width: 400, height: -5 })).toBe(false);
    });
  });
});
