// The local key vault: where one device keeps the secrets its harness needs.
// That is the key to the zerg API plane, and whatever else the person puts in
// (model provider keys, credentials for their own function's systems).
//
// It is one encrypted file and works the same on every operating system: it
// uses nothing but Node's crypto, no keychain, keyring or other OS service.
// Secrets are sealed with AES-256-GCM. The key that seals them is either
//   - derived from a passphrase the person chose (scrypt), and then nothing on
//     the disk can open the vault without it, or
//   - a random key kept beside the vault in a file only the user can read,
//     which protects against the vault file being copied alone, and no more.
// Nothing here is ever sent to the platform.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Lock = "passphrase" | "device-key";

export class VaultLocked extends Error {}

export interface Vault {
  readonly lock: Lock;
  /** Where the secrets are and what protects them, in words a person can act on. */
  readonly where: string;
  get(name: string): string | undefined;
  set(name: string, value: string): void;
  delete(name: string): boolean;
  /** Names only, never values. */
  list(): string[];
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
function checkName(name: string) {
  if (!NAME.test(name)) throw new Error(`"${name}" is not a usable name: letters, digits and underscores, starting with a letter`);
}

type Sealed = { iv: string; tag: string; data: string };
type Stored = {
  version: 1;
  lock: Lock;
  /** scrypt salt, for a passphrase lock. */
  salt?: string;
  /** A known value sealed with the key, so a wrong passphrase is told apart from a damaged file. */
  check: Sealed;
  secrets: Record<string, Sealed>;
};

function seal(key: Buffer, text: string, name: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  // the name is bound in, so a sealed value cannot be moved under another name
  c.setAAD(Buffer.from(name));
  const data = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function open(key: Buffer, s: Sealed, name: string): string {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"));
  d.setAAD(Buffer.from(name));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
}

const CHECK = "zerg vault";

/** Write a file whole, readable by the user only (the mode means nothing on Windows, where the user's profile ACL applies). */
function writePrivate(file: string, text: string | Buffer) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  try {
    chmodSync(`${file}.tmp`, 0o600);
  } catch {}
  renameSync(`${file}.tmp`, file);
}

class FileVault implements Vault {
  constructor(
    private file: string,
    private key: Buffer,
    readonly lock: Lock,
  ) {}
  get where() {
    return this.lock === "passphrase"
      ? `${this.file} (encrypted; opened with your passphrase)`
      : `${this.file} (encrypted; its key is in a file beside it that only you can read)`;
  }
  private read(): Stored {
    return JSON.parse(readFileSync(this.file, "utf8"));
  }
  get(name: string) {
    checkName(name);
    const s = this.read().secrets[name];
    return s ? open(this.key, s, name) : undefined;
  }
  set(name: string, value: string) {
    checkName(name);
    const all = this.read();
    all.secrets[name] = seal(this.key, value, name);
    writePrivate(this.file, JSON.stringify(all));
  }
  delete(name: string) {
    checkName(name);
    const all = this.read();
    if (!(name in all.secrets)) return false;
    delete all.secrets[name];
    writePrivate(this.file, JSON.stringify(all));
    return true;
  }
  list() {
    return Object.keys(this.read().secrets).sort();
  }
}

const derive = (passphrase: string, salt: Buffer) => scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export const vaultExists = (dir: string) => existsSync(join(dir, "vault.json"));

/** How an existing vault is locked, without opening it. */
export function vaultLock(dir: string): Lock | undefined {
  try {
    return (JSON.parse(readFileSync(join(dir, "vault.json"), "utf8")) as Stored).lock;
  } catch {
    return undefined;
  }
}

/**
 * Open the vault under `dir`, creating it if there is none. A new vault is
 * locked with `passphrase` when one is given, else with a device key. An
 * existing passphrase vault needs its passphrase: without it, or with the wrong
 * one, this throws VaultLocked.
 */
export function openVault(dir: string, passphrase?: string): Vault {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "vault.json");
  const keyFile = join(dir, "device.key");

  if (!existsSync(file)) {
    let key: Buffer;
    let stored: Stored;
    if (passphrase) {
      const salt = randomBytes(16);
      key = derive(passphrase, salt);
      stored = { version: 1, lock: "passphrase", salt: salt.toString("base64"), check: seal(key, CHECK, "check"), secrets: {} };
    } else {
      key = randomBytes(32);
      writePrivate(keyFile, key.toString("base64"));
      stored = { version: 1, lock: "device-key", check: seal(key, CHECK, "check"), secrets: {} };
    }
    writePrivate(file, JSON.stringify(stored));
    return new FileVault(file, key, stored.lock);
  }

  const stored = JSON.parse(readFileSync(file, "utf8")) as Stored;
  let key: Buffer;
  if (stored.lock === "passphrase") {
    if (!passphrase) throw new VaultLocked("the vault is locked with a passphrase");
    key = derive(passphrase, Buffer.from(stored.salt!, "base64"));
  } else {
    if (!existsSync(keyFile)) throw new VaultLocked(`the vault's key file is missing (${keyFile}); the secrets in it cannot be recovered`);
    key = Buffer.from(readFileSync(keyFile, "utf8").trim(), "base64");
  }
  try {
    const ok = Buffer.from(open(key, stored.check, "check"));
    if (!timingSafeEqual(ok, Buffer.from(CHECK))) throw new Error();
  } catch {
    throw new VaultLocked(stored.lock === "passphrase" ? "wrong passphrase" : "the vault's key file does not match the vault");
  }
  return new FileVault(file, key, stored.lock);
}

/** Lock an open vault a different way: every secret is sealed again under the new key. */
export function relock(dir: string, current: Vault, passphrase?: string): Vault {
  const secrets = Object.fromEntries(current.list().map((n) => [n, current.get(n)!]));
  const backup = join(dir, "vault.json.old");
  renameSync(join(dir, "vault.json"), backup);
  rmSync(join(dir, "device.key"), { force: true });
  const next = openVault(dir, passphrase);
  for (const [n, v] of Object.entries(secrets)) next.set(n, v);
  rmSync(backup, { force: true });
  return next;
}

/** Remove the vault and everything in it from this device. */
export function destroyVault(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}
