import { describe, expect, it, vi } from "vitest";
import {
  hashDeviceUuid,
  parseMacOsPlatformUuid,
  parseWindowsMachineGuid,
  resolveDeviceFingerprint,
} from "./device-fingerprint.js";

const HEX_64_RE = /^[0-9a-f]{64}$/;

describe("device-fingerprint", () => {
  it("hashes normalized OS UUID deterministically into 64-hex SHA-256 without leaking raw input", () => {
    const raw = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";
    const first = hashDeviceUuid(raw);
    const second = hashDeviceUuid(`  ${raw.toLowerCase()}\n`);
    expect(first).toMatch(HEX_64_RE);
    expect(first).toBe(second);
    expect(first).not.toContain("a1b2c3d4");
    expect(hashDeviceUuid("   \n\t  ")).toBeUndefined();
  });

  it("extracts and hashes macOS IOPlatformUUID with fallback from /usr/sbin/ioreg to ioreg", () => {
    const ioregOutput = [
      "+-o Root  <class IORegistryEntry, id 0x100000100, retain 25>",
      '    "IOPlatformSerialNumber" = "C02XYZ"',
      '    "IOPlatformUUID" = "11111111-2222-3333-4444-555555555555"',
    ].join("\n");
    expect(parseMacOsPlatformUuid(ioregOutput)).toBe("11111111-2222-3333-4444-555555555555");

    const execCommand = vi.fn((cmd: string) => {
      if (cmd === "/usr/sbin/ioreg") throw new Error("ENOENT");
      return ioregOutput;
    });
    const fp = resolveDeviceFingerprint({ platform: "darwin", execCommand });
    expect(fp).toBe(hashDeviceUuid("11111111-2222-3333-4444-555555555555"));
    expect(execCommand).toHaveBeenCalledTimes(2);
    expect(execCommand).toHaveBeenNthCalledWith(1, "/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
    expect(execCommand).toHaveBeenNthCalledWith(2, "ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
  });

  it("reads Linux /etc/machine-id and falls back to /var/lib/dbus/machine-id", () => {
    const readFile = vi.fn((filePath: string) => {
      if (filePath === "/etc/machine-id") return "  \n";
      if (filePath === "/var/lib/dbus/machine-id") return "0123456789abcdef0123456789abcdef\n";
      throw new Error("ENOENT");
    });
    const fp = resolveDeviceFingerprint({ platform: "linux", readFile });
    expect(fp).toBe(hashDeviceUuid("0123456789abcdef0123456789abcdef"));
    expect(readFile).toHaveBeenNthCalledWith(1, "/etc/machine-id");
    expect(readFile).toHaveBeenNthCalledWith(2, "/var/lib/dbus/machine-id");
  });

  it("extracts and hashes Windows MachineGuid from reg query output", () => {
    const regOutput = [
      "",
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography",
      "    MachineGuid    REG_SZ    9f8e7d6c-5b4a-3210-fedc-ba9876543210",
      "",
    ].join("\r\n");
    expect(parseWindowsMachineGuid(regOutput)).toBe("9f8e7d6c-5b4a-3210-fedc-ba9876543210");

    const execCommand = vi.fn(() => regOutput);
    const fp = resolveDeviceFingerprint({ platform: "win32", execCommand });
    expect(fp).toBe(hashDeviceUuid("9f8e7d6c-5b4a-3210-fedc-ba9876543210"));
    expect(execCommand).toHaveBeenCalledWith("reg", [
      "query",
      "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
      "/v",
      "MachineGuid",
    ]);
  });

  it("returns undefined cleanly when OS UUID is unavailable or platform is unsupported", () => {
    expect(
      resolveDeviceFingerprint({
        platform: "darwin",
        execCommand: () => {
          throw new Error("command failed");
        },
      }),
    ).toBeUndefined();
    expect(
      resolveDeviceFingerprint({
        platform: "linux",
        readFile: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBeUndefined();
    expect(
      resolveDeviceFingerprint({
        platform: "win32",
        execCommand: () => "no guid here",
      }),
    ).toBeUndefined();
    expect(resolveDeviceFingerprint({ platform: "freebsd" })).toBeUndefined();
  });
});
