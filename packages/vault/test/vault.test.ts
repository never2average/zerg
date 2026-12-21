import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultLocked, destroyVault, openVault, relock, vaultLock } from "../src/index";

const tmp = mkdtempSync(join(tmpdir(), "zerg-vault-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const awkward = `p@ss "quoted" \\ back\nnew line ünïcode $HOME`;
const onDisk = (dir: string) => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");

test("device-key vault: secrets are encrypted on disk and come back whole", () => {
  const dir = join(tmp, "a");
  const v = openVault(dir);
  expect(v.lock).toBe("device-key");
  expect(v.get("ZERG_KEY")).toBeUndefined();
  v.set("ZERG_KEY", "zk_KEY-1_abc");
  v.set("ODD", awkward);
  v.set("ZERG_KEY", "zk_KEY-2_def"); // replaces
  expect(() => v.set("bad name", "x")).toThrow(/usable name/);

  const again = openVault(dir);
  expect(again.get("ZERG_KEY")).toBe("zk_KEY-2_def");
  expect(again.get("ODD")).toBe(awkward);
  expect(again.list()).toEqual(["ODD", "ZERG_KEY"]);
  expect(onDisk(dir)).not.toContain("zk_KEY-2_def");
  if (process.platform !== "win32") {
    expect(statSync(join(dir, "vault.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "device.key")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  }
  expect(again.delete("ODD")).toBe(true);
  expect(again.delete("ODD")).toBe(false);

  // without its key file the vault cannot be opened, and a different key does not fit
  const key = readFileSync(join(dir, "device.key"), "utf8");
  writeFileSync(join(dir, "device.key"), Buffer.alloc(32, 7).toString("base64"));
  expect(() => openVault(dir)).toThrow(VaultLocked);
  writeFileSync(join(dir, "device.key"), key);
  expect(openVault(dir).get("ZERG_KEY")).toBe("zk_KEY-2_def");
});

test("passphrase vault: nothing on the disk opens it", () => {
  const dir = join(tmp, "b");
  openVault(dir, "correct horse").set("API_KEY", "sk-secret");
  expect(vaultLock(dir)).toBe("passphrase");
  expect(readdirSync(dir)).toEqual(["vault.json"]); // no key file
  expect(onDisk(dir)).not.toContain("sk-secret");
  expect(() => openVault(dir)).toThrow(/locked with a passphrase/);
  expect(() => openVault(dir, "wrong")).toThrow(/wrong passphrase/);
  expect(openVault(dir, "correct horse").get("API_KEY")).toBe("sk-secret");
});

test("a sealed value cannot be moved under another name, and tampering is noticed", () => {
  const dir = join(tmp, "c");
  const v = openVault(dir);
  v.set("A", "one");
  v.set("B", "two");
  const file = join(dir, "vault.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  stored.secrets.B = stored.secrets.A;
  writeFileSync(file, JSON.stringify(stored));
  expect(v.get("A")).toBe("one");
  expect(() => v.get("B")).toThrow();
});

test("relock changes how the vault is protected and keeps what is in it", () => {
  const dir = join(tmp, "d");
  const v = openVault(dir);
  v.set("A", "one");
  const locked = relock(dir, v, "new passphrase");
  expect(locked.lock).toBe("passphrase");
  expect(readdirSync(dir)).toEqual(["vault.json"]);
  expect(openVault(dir, "new passphrase").get("A")).toBe("one");
  const back = relock(dir, openVault(dir, "new passphrase"));
  expect(back.lock).toBe("device-key");
  expect(openVault(dir).get("A")).toBe("one");
  destroyVault(dir);
  expect(() => readdirSync(dir)).toThrow();
});
