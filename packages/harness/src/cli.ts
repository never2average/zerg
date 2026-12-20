#!/usr/bin/env bun
// zerg: pi, set up as a harness that connects to a zerg API plane.
//   zerg login --url <api-url> --key <key>    save the connection for this device
//   zerg [anything pi accepts]                run the harness
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const home = process.env.ZERG_HOME ?? join(homedir(), ".zerg");
const agentDir = join(home, "agent");
const configFile = join(home, "config.json");
const here = dirname(new URL(import.meta.url).pathname);
const args = process.argv.slice(2);

type Config = { url: string; key: string };

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function readConfig(): Config {
  const url = process.env.ZERG_API_URL;
  const key = process.env.ZERG_KEY;
  if (url && key) return { url, key };
  if (!existsSync(configFile)) fail("Not connected. Run: zerg login --url <api-url> --key <key>");
  return JSON.parse(readFileSync(configFile, "utf8"));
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
      headers: { Authorization: "Bearer ${ZERG_KEY}" },
      exposure: "direct",
      description: "The company: who owns what, your TODO list and inbox, budgets, artifacts and the harness library.",
    },
  };
  writeFileSync(mcpFile, JSON.stringify(mcp, null, 2));
  copyFileSync(join(here, "../extension/zerg.ts"), join(agentDir, "extensions", "zerg.ts"));
  copyFileSync(join(here, "../extension/APPEND_SYSTEM.md"), join(agentDir, "APPEND_SYSTEM.md"));
}

if (args[0] === "login") {
  const flag = (name: string) => args[args.indexOf(name) + 1];
  const url = args.includes("--url") ? flag("--url")?.replace(/\/+$/, "").replace(/\/mcp$/, "") : undefined;
  const key = args.includes("--key") ? flag("--key") : undefined;
  if (!url || !key) fail("usage: zerg login --url <api-url> --key <key>");
  const r = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  }).catch((e) => fail(`Could not reach ${url}: ${e.message}`));
  if (!r.ok) fail(`The API plane refused this key (${r.status}): ${await r.text()}`);
  const me = JSON.parse(((await r.json()) as any).result.content[0].text);
  mkdirSync(home, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ url, key }, null, 2));
  chmodSync(configFile, 0o600);
  prepareAgentDir(url);
  console.log(`Connected as ${me.harness_name} (${me.function_name}). Run "zerg" to start.`);
  process.exit(0);
}

const config = readConfig();
prepareAgentDir(config.url);
const require = createRequire(import.meta.url);
const pkgFile = require.resolve("@earendil-works/pi-coding-agent/package.json");
const pi = join(dirname(pkgFile), JSON.parse(readFileSync(pkgFile, "utf8")).bin.pi);
const child = Bun.spawn(["node", pi, ...args], {
  stdio: ["inherit", "inherit", "inherit"],
  env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ZERG_API_URL: config.url, ZERG_KEY: config.key },
});
process.exit(await child.exited);
