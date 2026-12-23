import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeKeychainServiceName } from "@alook/agent-driver/host";
import { AccountStore, AccountStoreError, backendToAccountPool, poolToBackends } from "./account-store.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-store-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("AccountStore", () => {
  it("maps codex-cli and codex-app onto the shared codex pool", () => {
    expect(backendToAccountPool("codex-cli")).toBe("codex");
    expect(backendToAccountPool("codex-app")).toBe("codex");
    expect(backendToAccountPool("claude")).toBe("claude");
    expect(backendToAccountPool("agy")).toBe("agy");
    expect(backendToAccountPool("devin")).toBe("devin");
    expect(backendToAccountPool("opencode")).toBe("opencode");
    expect(backendToAccountPool("cursor")).toBeNull();
    expect(poolToBackends("codex")).toEqual(["codex-cli", "codex-app"]);
    expect(poolToBackends("devin")).toEqual(["devin"]);
    expect(poolToBackends("opencode")).toEqual(["opencode"]);
  });

  it("persists state with 0700/0600 permissions (including root & pool dirs), ownership markers, and synthesized Default row", () => {
    const root = makeTmp();
    vi.stubEnv("ALOOK_HOME", "");
    const store = new AccountStore({ hostHomeDir: root });
    expect(store.accountsDir).toBe(join(root, ".alook", "accounts"));

    const initial = store.list("claude");
    expect(initial.revision).toBe(0);
    expect(initial.activeAccountId).toBeNull();
    expect(initial.switchThresholdPercent).toBe(5);
    expect(initial.autoSwitchEnabled).toBe(false);
    expect(initial.accounts).toEqual([
      { id: "default", label: "Default", isDefault: true, active: true, order: 0 },
    ]);

    const { account: a1, homeDir: home1 } = store.addOrUpdateAccount("claude", {
      id: "acc_work",
      label: "Work",
      email: "work@example.test",
    });
    expect(a1.id).toBe("acc_work");
    expect(existsSync(join(root, ".alook", "accounts", "claude", "acc_work", ".alook-account"))).toBe(true);
    expect(existsSync(home1)).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(join(root, ".alook", "accounts")).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, ".alook", "accounts", "claude")).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, ".alook", "accounts", "claude", "state.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, ".alook", "accounts", "claude", "acc_work", ".alook-account")).mode & 0o777).toBe(0o600);
    }

    store.switchAccount("claude", "acc_work", { expectedRevision: 1 });
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 12 }, { expectedRevision: 2 });
    store.rename("claude", "acc_work", "Work Primary", { expectedRevision: 3 });

    const listed = store.list("claude");
    expect(listed.revision).toBe(4);
    expect(listed.activeAccountId).toBe("acc_work");
    expect(listed.autoSwitchEnabled).toBe(true);
    expect(listed.switchThresholdPercent).toBe(12);
    expect(listed.accounts.map((a) => ({ id: a.id, label: a.label, active: a.active, isDefault: a.isDefault }))).toEqual([
      { id: "default", label: "Default", active: false, isDefault: true },
      { id: "acc_work", label: "Work Primary", active: true, isDefault: false },
    ]);
  });

  it("enforces global expectedRevision and independent per-pool expectedPoolRevision", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account: a1 } = store.addOrUpdateAccount("codex", { id: "acc_1", label: "One" });
    const { account: a2 } = store.addOrUpdateAccount("codex", { id: "acc_2", label: "Two" });

    for (const fn of [
      () => store.switchAccount("codex", a1.id, { expectedRevision: 0 }),
      () => store.setPolicy("codex", { autoSwitchEnabled: true }, { expectedRevision: 0 }),
      () => store.rename("codex", a1.id, "Renamed", { expectedRevision: 0 }),
      () => store.reorder("codex", [a2.id, a1.id], { expectedRevision: 0 }),
    ]) {
      expect(fn).toThrow(expect.objectContaining({ code: "ACCOUNTS_CONFLICT" }));
    }
    await expect(store.remove("codex", a1.id, { expectedRevision: 0 })).rejects.toMatchObject({ code: "ACCOUNTS_CONFLICT" });

    // Mutating claude bumps global revision but NOT codex poolRevision
    const codexPoolRev = store.getPoolRevision("codex");
    store.addOrUpdateAccount("claude", { id: "acc_c1", label: "Claude One" });
    expect(() => store.switchAccount("codex", a1.id, { expectedPoolRevision: codexPoolRev })).not.toThrow();

    expect(() => store.setPolicy("codex", { switchThresholdPercent: 0 })).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(() => store.setPolicy("codex", { switchThresholdPercent: 51 })).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(() => store.setPolicy("codex", { switchThresholdPercent: 5.5 })).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(() => store.rename("codex", "default", "Nope")).toThrow(expect.objectContaining({ code: "DEFAULT_ACCOUNT_PROTECTED" }));
    await expect(store.remove("codex", "default")).rejects.toMatchObject({ code: "DEFAULT_ACCOUNT_PROTECTED" });
    expect(() => store.reorder("codex", [a1.id])).toThrow(expect.objectContaining({ code: "INVALID_REORDER" }));

    store.reorder("codex", [a2.id, "default", a1.id], { expectedRevision: store.getRevision() });
    expect(store.list("codex").accounts.map((a) => a.id)).toEqual([a2.id, "default", a1.id]);
  });

  it.each(["CON", "prn", "AUX", "nul", "COM1", "com9", "LPT1", "lpt9", "default", "../escape"])(
    "rejects reserved or invalid account id %s with path-free error",
    (badId) => {
      const root = makeTmp();
      const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
      let caught: unknown;
      try {
        store.accountDir("claude", badId);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AccountStoreError);
      expect((caught as AccountStoreError).code).toBe("INVALID_REQUEST");
      expect((caught as AccountStoreError).message).not.toContain(root);
    },
  );

  it("rejects live symlinks, dangling symlinks, ancestor symlinks, and native home overlaps with path-free messages", () => {
    const root = makeTmp();
    const nativeClaude = join(root, ".claude");
    mkdirSync(nativeClaude, { recursive: true });

    const assertUnsafePathFree = (fn: () => void) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AccountStoreError);
      expect((caught as AccountStoreError).code).toBe("UNSAFE_PATH");
      expect((caught as AccountStoreError).message).not.toContain(root);
    };

    const overlappingStore = new AccountStore({ accountsDir: nativeClaude, hostHomeDir: root });
    assertUnsafePathFree(() => overlappingStore.addOrUpdateAccount("claude", { id: "acc_bad", label: "Bad" }));

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const poolDir = join(root, ".alook", "accounts", "claude");
    mkdirSync(poolDir, { recursive: true });

    // Live symlink
    symlinkSync(nativeClaude, join(poolDir, "acc_link"), process.platform === "win32" ? "junction" : "dir");
    assertUnsafePathFree(() => store.prepareAccountDir("claude", "acc_link"));

    // Dangling symlink (target does NOT exist!)
    symlinkSync(join(root, "does-not-exist"), join(poolDir, "acc_dangling"), process.platform === "win32" ? "junction" : "dir");
    assertUnsafePathFree(() => store.prepareAccountDir("claude", "acc_dangling"));

    // Dangling symlink at state.json
    const agyPoolDir = join(root, ".alook", "accounts", "agy");
    mkdirSync(agyPoolDir, { recursive: true });
    symlinkSync(join(root, "missing-state.json"), join(agyPoolDir, "state.json"));
    assertUnsafePathFree(() => store.addOrUpdateAccount("agy", { id: "acc_g1", label: "G1" }));
  });

  it("refuses deleting an account directory missing a valid .alook-account marker and cleans Claude hashed Keychain on remove", async () => {
    const root = makeTmp();
    const deleteClaudeKeychainItem = vi.fn(async () => {});
    const store = new AccountStore({
      alookHome: join(root, ".alook"),
      hostHomeDir: root,
      platform: "darwin",
      deleteClaudeKeychainItem,
    });

    const { account, homeDir } = store.addOrUpdateAccount("claude", { id: "acc_del", label: "Temp" });
    store.switchAccount("claude", account.id);

    const markerPath = join(root, ".alook", "accounts", "claude", account.id, ".alook-account");
    writeFileSync(markerPath, JSON.stringify({ version: 1, pool: "codex", accountId: "other" }));
    await expect(store.remove("claude", account.id)).rejects.toMatchObject({ code: "OWNERSHIP_MARKER_INVALID" });
    expect(existsSync(homeDir)).toBe(true);

    writeFileSync(markerPath, JSON.stringify({ version: 1, pool: "claude", accountId: account.id, createdAt: "2026-01-01T00:00:00Z" }));
    const next = await store.remove("claude", account.id);
    expect(next.activeAccountId).toBeNull();
    expect(existsSync(homeDir)).toBe(false);
    expect(deleteClaudeKeychainItem).toHaveBeenCalledTimes(1);
    expect(deleteClaudeKeychainItem).toHaveBeenCalledWith(claudeKeychainServiceName(homeDir));

    // Devin and OpenCode pools persist, switch, sum into global revision, and reject native directory overlap
    const devinAdded = store.addOrUpdateAccount("devin", { id: "acc_devin", label: "Devin Pro" });
    const ocAdded = store.addOrUpdateAccount("opencode", { id: "acc_oc", label: "OpenCode Team" });
    store.switchAccount("devin", devinAdded.account.id);
    store.switchAccount("opencode", ocAdded.account.id);
    expect(store.getActiveAccount("devin").accountId).toBe("acc_devin");
    expect(store.getActiveAccount("opencode").accountId).toBe("acc_oc");
    expect(store.readAllPools().revision).toBe(
      store.getPoolRevision("claude")
      + store.getPoolRevision("codex")
      + store.getPoolRevision("agy")
      + store.getPoolRevision("devin")
      + store.getPoolRevision("opencode"),
    );

    const nativeOverlap = new AccountStore({ accountsDir: join(root, ".local", "share", "devin"), hostHomeDir: root });
    expect(() => nativeOverlap.addOrUpdateAccount("devin", { id: "acc_bad", label: "Bad" })).toThrow(expect.objectContaining({ code: "UNSAFE_PATH" }));
    const winOverlap = new AccountStore({ accountsDir: join(root, "AppData", "Roaming", "opencode"), hostHomeDir: root });
    expect(() => winOverlap.addOrUpdateAccount("opencode", { id: "acc_bad2", label: "Bad2" })).toThrow(expect.objectContaining({ code: "UNSAFE_PATH" }));
  });

  it("caches warm state/home reads while immediately detecting external edits and mid-flight symlink swaps", () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account, homeDir } = store.addOrUpdateAccount("codex", { id: "acc_cached", label: "Initial" });
    store.switchAccount("codex", account.id);

    const first = store.getState("codex");
    const second = store.getState("codex");
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(store.getActiveAccount("codex")).toEqual({ accountId: "acc_cached", homeDir });

    const statePath = join(root, ".alook", "accounts", "codex", "state.json");
    const mutated = { ...first, revision: first.revision + 5, switchThresholdPercent: 25 };
    writeFileSync(statePath, JSON.stringify(mutated, null, 2) + "\n", { mode: 0o600 });
    expect(store.getState("codex").switchThresholdPercent).toBe(25);
    expect(store.getState("codex").revision).toBe(first.revision + 5);

    if (process.platform !== "win32") {
      rmSync(statePath, { force: true });
      symlinkSync(join(root, "outside.json"), statePath);
      expect(() => store.getState("codex")).toThrow(expect.objectContaining({ code: "UNSAFE_PATH" }));

      rmSync(homeDir, { recursive: true, force: true });
      symlinkSync(root, homeDir, "dir");
      expect(() => store.accountHomeDir("codex", "acc_cached")).toThrow(expect.objectContaining({ code: "UNSAFE_PATH" }));
    }
  });

  it("does not poison stateCache when reading an existing state.json fails transiently", () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account } = store.addOrUpdateAccount("codex", { id: "acc_transient", label: "Transient" });
    store.switchAccount("codex", account.id);

    const freshStore = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    });
    expect(freshStore.getState("codex").activeAccountId).toBeNull();
    expect(freshStore.getState("codex").activeAccountId).toBe("acc_transient");
  });

  it("does not cache missing paths in verifiedHomeCache and bounds cache size", () => {
    const root = makeTmp();
    mkdirSync(join(root, ".alook", "accounts"), { recursive: true });
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    // First call when account home does not exist yet must not populate verifiedHomeCache
    expect(store.accountHomeDir("codex", "acc_future")).toBe(join(root, ".alook", "accounts", "codex", "acc_future", "home"));
    const cache = (store as unknown as { verifiedHomeCache: Map<string, string> }).verifiedHomeCache;
    expect(cache.size).toBe(0);

    if (process.platform !== "win32") {
      // Native dir symlink pointing at accountsDir while account home is still missing must trigger UNSAFE_PATH
      symlinkSync(join(root, ".alook", "accounts"), join(root, ".codex"), "dir");
      expect(() => store.accountHomeDir("codex", "acc_future")).toThrow(expect.objectContaining({ code: "UNSAFE_PATH" }));
    }

    // Populate >256 existing homes and verify bounded cache remains functional without throwing
    const capRoot = makeTmp();
    const capStore = new AccountStore({ alookHome: join(capRoot, ".alook"), hostHomeDir: capRoot });
    for (let i = 0; i < 270; i += 1) {
      const id = `acc_cap_${i}`;
      mkdirSync(join(capRoot, ".alook", "accounts", "codex", id, "home"), { recursive: true });
      expect(capStore.accountHomeDir("codex", id)).toBe(join(capRoot, ".alook", "accounts", "codex", id, "home"));
    }
    const cacheMap = (capStore as unknown as { verifiedHomeCache: Map<string, string> }).verifiedHomeCache;
    expect(cacheMap.size).toBeLessThanOrEqual(256);
  });
});
