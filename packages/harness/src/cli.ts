#!/usr/bin/env bun
// zerg: pi, set up as a harness that connects to a zerg API plane.
//   zerg login --url <api-url> [--key <key>]   save the connection for this device
//   zerg status                                who am I, which harness, is the API plane reachable
//   zerg logout [--revoke]                     forget the saved connection; --revoke also ends the key on the platform
//   zerg vault [list | set NAME | rm NAME]     this device's key vault; set reads the secret from stdin
//   zerg vault lock | unlock                   protect the vault with a passphrase, or go back to a device key
//   zerg [anything pi accepts]                 run the harness
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type Vault, VaultLocked, destroyVault, openVault, relock, vaultExists, vaultLock } from "@zerg/vault";
import { type Api, Refused, call } from "../extension/zerg.ts";

const require = createRequire(import.meta.url);

const home = process.env.ZERG_HOME ?? join(homedir(), ".zerg");
const agentDir = join(home, "agent");
const configFile = join(home, "config.json");
// the directory as a path, not taken from the URL: there a space is "%20" and the files would not be found
const here = import.meta.dir;
const args = process.argv.slice(2);

const vaultDir = join(home, "vault");

/** One line typed at the terminal without being shown. */
async function askHidden(question: string): Promise<string> {
  process.stderr.write(question);
  process.stdin.setRawMode(true);
  let typed = "";
  try {
    for await (const chunk of process.stdin) {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return typed;
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else typed += ch;
      }
    }
    return typed;
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stderr.write("\n");
  }
}

/** The passphrase for a passphrase-locked vault: ZERG_VAULT_PASSPHRASE, else asked for at the terminal. */
async function passphrase(question = "Vault passphrase: "): Promise<string> {
  if (process.env.ZERG_VAULT_PASSPHRASE) return process.env.ZERG_VAULT_PASSPHRASE;
  if (!process.stdin.isTTY) fail("The vault is locked with a passphrase. Put it in ZERG_VAULT_PASSPHRASE, or run zerg at a terminal.");
  return askHidden(question);
}

let opened: Vault | undefined;
/** This device's vault, opened once per run. A new one is locked with a device key until the person runs zerg vault lock. */
async function vault(): Promise<Vault> {
  if (opened) return opened;
  try {
    return (opened = openVault(vaultDir, vaultLock(vaultDir) === "passphrase" ? await passphrase() : undefined));
  } catch (e) {
    if (e instanceof VaultLocked) fail(`The vault could not be opened: ${e.message}.`);
    throw e;
  }
}
/** The vault's name for the key to the API plane. Everything else in it is the person's own. */
const PLANE_KEY = "ZERG_KEY";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

/** The connection in use: the environment wins, so a background agent needs no file. */
async function findConfig(): Promise<(Api & { from: string }) | undefined> {
  const url = process.env.ZERG_API_URL;
  const key = process.env.ZERG_KEY;
  if (url && key) return { url, key, from: "ZERG_API_URL and ZERG_KEY" };
  if (!existsSync(configFile)) return undefined;
  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  if (!saved.key && !vaultExists(vaultDir)) return undefined;
  const v = await vault();
  if (saved.key) {
    // earlier versions kept the key in this file: move it into the vault and take it out of here
    v.set(PLANE_KEY, saved.key);
    saveConfig(saved.url);
  }
  const stored = v.get(PLANE_KEY);
  if (!stored) return undefined;
  return { url: saved.url, key: stored, from: v.where };
}

/** The file holds only where the API plane is. The key is in the vault. */
function saveConfig(apiUrl: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // the mode only applies when the file is created, so set it again for a file that was already there
  writeFileSync(configFile, JSON.stringify({ url: apiUrl }, null, 2), { mode: 0o600 });
  chmodSync(configFile, 0o600);
}

/** Lay down what pi reads: the MCP connection, the zerg extension and the system prompt addition. */
function prepareAgentDir(apiUrl: string) {
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  const mcpFile = join(agentDir, "mcp.json");
  const mcp = existsSync(mcpFile) ? JSON.parse(readFileSync(mcpFile, "utf8")) : {};
  mcp.mcpServers = {
    ...mcp.mcpServers,
    zerg: {
      url: `${apiUrl}/mcp`,
      // the key is not written here: pi fills it in from the environment the launcher sets
      headers: { Authorization: "Bearer ${ZERG_KEY}" },
      exposure: "direct",
      description: "The company: who owns what, your TODO list and inbox, budgets, artifacts and the harness library.",
    },
  };
  writeFileSync(mcpFile, JSON.stringify(mcp, null, 2));
  // The extension goes in as a directory of two files: itself, and the tracker package's one source
  // file beside it, since nothing in the agent directory can resolve the repository's packages.
  const ext = join(agentDir, "extensions", "zerg");
  mkdirSync(ext, { recursive: true });
  rmSync(join(agentDir, "extensions", "zerg.ts"), { force: true }); // where earlier versions put it
  writeFileSync(join(ext, "index.ts"), readFileSync(join(here, "../extension/zerg.ts"), "utf8").replace('"@zerg/tracker"', '"./tracker.ts"'));
  copyFileSync(require.resolve("@zerg/tracker"), join(ext, "tracker.ts"));
  copyFileSync(join(here, "../extension/APPEND_SYSTEM.md"), join(agentDir, "APPEND_SYSTEM.md"));
}

const describe = (me: any) => `${me.harness_name} (${me.harness_id}) for ${me.function_name}`;

if (args[0] === "login") {
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const url = flag("--url")?.replace(/\/+$/, "").replace(/\/mcp$/, "");
  // ZERG_KEY lets the key stay out of the shell history
  const key = flag("--key") ?? process.env.ZERG_KEY;
  if (!url || !key) fail("usage: zerg login --url <api-url> --key <key>     (or put the key in ZERG_KEY and leave --key out)");
  const me = await call({ url, key }, "whoami").catch((e) =>
    fail(e instanceof Refused || /answered \d+/.test(e.message) ? `Not connected: ${e.message}` : `Could not reach ${url}: ${e.message}`),
  );
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const v = await vault();
  v.set(PLANE_KEY, key);
  saveConfig(url);
  prepareAgentDir(url);
  console.log(`Connected as ${describe(me)}. The key is kept in ${v.where}. Run "zerg" to start.`);
  process.exit(0);
}

if (args[0] === "logout") {
  // Without --revoke only this device forgets the key, and the key itself stays valid.
  if (args.includes("--revoke")) {
    const config = await findConfig();
    if (!config) fail("Not connected, so there is no key here to revoke.");
    try {
      const me = await call(config, "whoami");
      await call(config, "key_revoke", { key: me.key_id });
      console.log(`Revoked ${me.key_id}: it no longer works on any device.`);
    } catch (e) {
      // keep the saved connection, so the revoke can be tried again
      fail(`The key was not revoked (${(e as Error).message}). Nothing was removed; try again, or ask a workspace admin to revoke it.`);
    }
  }
  const had = existsSync(configFile);
  rmSync(configFile, { force: true });
  // only the platform key goes: what the person put in the vault themselves is theirs to remove
  if (vaultExists(vaultDir)) (await vault()).delete(PLANE_KEY);
  // the local TODO list tracker is a copy of company data: it goes with the connection
  rmSync(join(home, "tracker"), { recursive: true, force: true });
  console.log(had ? `Logged out: removed ${configFile}.` : "Already logged out.");
  if (process.env.ZERG_API_URL && process.env.ZERG_KEY) console.log("ZERG_API_URL and ZERG_KEY are still set in this shell, and zerg will keep using them.");
  process.exit(0);
}

if (args[0] === "vault") {
  const [, verb = "list", name, extra] = args;
  if (verb === "destroy") {
    // needs no passphrase: this is also the way out when it is forgotten
    destroyVault(vaultDir);
    console.log("The vault and everything in it is removed from this device.");
    process.exit(0);
  }
  if (verb === "lock") {
    const v = await vault();
    if (v.lock === "passphrase") fail("The vault is already locked with a passphrase. Run zerg vault unlock first to change it.");
    const first = process.env.ZERG_VAULT_PASSPHRASE ?? (process.stdin.isTTY ? await askHidden("New vault passphrase: ") : fail("Put the new passphrase in ZERG_VAULT_PASSPHRASE, or run this at a terminal."));
    if (first.length < 8) fail("Use a passphrase of at least 8 characters.");
    if (!process.env.ZERG_VAULT_PASSPHRASE && (await askHidden("Again: ")) !== first) fail("The two did not match. Nothing was changed.");
    console.log(`Locked: ${relock(vaultDir, v, first).where}. zerg will ask for the passphrase each time it starts; there is no way to recover it.`);
    process.exit(0);
  }
  if (verb === "unlock") {
    const v = await vault();
    if (v.lock === "device-key") fail("The vault is not locked with a passphrase.");
    console.log(`Unlocked: ${relock(vaultDir, v).where}.`);
    process.exit(0);
  }
  const v = await vault();
  if (verb === "list") {
    const names = v.list();
    console.log(`Vault: ${v.where}`);
    // names only: a secret is never shown
    for (const n of names) console.log(`  ${n}${n === PLANE_KEY ? "   (the key to the API plane)" : ""}`);
    if (!names.length) console.log("  empty");
    process.exit(0);
  }
  if (verb === "set" && name) {
    if (extra !== undefined) fail("Give the value on stdin, not as an argument: arguments end up in shell history.");
    if (name === PLANE_KEY) fail("ZERG_KEY is set by zerg login.");
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) fail("Name the secret like an environment variable (for example ANTHROPIC_API_KEY): that is how the harness receives it.");
    if (process.stdin.isTTY) console.error(`Paste the value for ${name}, then press Enter and Ctrl-D:`);
    // from stdin, never an argument: arguments end up in shell history and are visible to other processes
    const value = (await Bun.stdin.text()).replace(/\r?\n$/, "");
    if (!value) fail("No value given on stdin.");
    v.set(name, value);
    console.log(`Stored ${name} in ${v.where}.`);
    process.exit(0);
  }
  if (verb === "rm" && name) {
    if (name === PLANE_KEY) fail("Use zerg logout to remove the key to the API plane.");
    console.log(v.delete(name) ? `Removed ${name}.` : `Nothing stored as ${name}.`);
    process.exit(0);
  }
  fail("usage: zerg vault [list | set NAME | rm NAME | lock | unlock | destroy]");
}

if (args[0] === "status") {
  const config = await findConfig();
  if (!config) {
    console.log("Not connected. Run: zerg login --url <api-url> --key <key>");
    process.exit(1);
  }
  console.log(`API plane  ${config.url}`);
  console.log(`Key from   ${config.from}`);
  try {
    const me = await call(config, "whoami");
    const [inbox, library] = await Promise.all([call(config, "inbox"), call(config, "harness_library")]);
    console.log("Reachable  yes");
    console.log(`Harness    ${me.harness_name} (${me.harness_id})`);
    console.log(`Function   ${me.function_name} (${me.function_id})`);
    console.log(`Person     ${me.person_id ?? "none: a background agent"}`);
    console.log(`Device     ${me.device_id ?? "none"}`);
    console.log(`Inbox      ${inbox.length} waiting on your function`);
    const others = library.filter((h: any) => h.can_switch && !h.active);
    console.log(`Can switch ${others.length ? others.map((h: any) => `${h.name} (${h.id})`).join(", ") : "to no other harness"}`);
    process.exit(0);
  } catch (e) {
    const message = (e as Error).message;
    // an answer, even a refusal, means the plane is up and the problem is the key or the harness
    const answered = e instanceof Refused || /answered \d+/.test(message);
    console.log(`Reachable  ${answered ? "yes" : "no"}`);
    console.log(`Problem    ${message}`);
    process.exit(1);
  }
}

const config = (await findConfig()) ?? fail("Not connected. Run: zerg login --url <api-url> --key <key>");
prepareAgentDir(config.url);
const pkgFile = require.resolve("@earendil-works/pi-coding-agent/package.json");
const pi = join(dirname(pkgFile), JSON.parse(readFileSync(pkgFile, "utf8")).bin.pi);
// What the person keeps in the vault reaches the harness as environment variables, which is where pi
// and its tools look for provider keys. A value already set in this shell wins.
const secrets: Record<string, string> = {};
if (vaultExists(vaultDir)) {
  const v = await vault();
  for (const name of v.list()) {
    const value = name === PLANE_KEY ? undefined : v.get(name);
    if (value !== undefined) secrets[name] = value;
  }
}
const child = Bun.spawn(["node", pi, ...args], {
  stdio: ["inherit", "inherit", "inherit"],
  env: { ...secrets, ...process.env, ZERG_HOME: home, PI_CODING_AGENT_DIR: agentDir, ZERG_API_URL: config.url, ZERG_KEY: config.key },
});
// Asked to stop, the launcher passes the request on and waits: pi ends its session in an orderly way
// (the rest of the transcript is sent, the session is closed on the platform), and only then does this
// process exit. Without this the launcher would die at once and leave pi running with nobody waiting for it.
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const)
  process.on(signal, () => {
    // Ctrl-C at a terminal reaches pi directly; sending it again would read as a second, impatient one
    if (signal === "SIGINT" && process.stdin.isTTY) return;
    child.kill(signal);
  });
process.exit(await child.exited);
