// The launcher and the extension where review found them wanting: a checkout
// path with a space, being asked to stop, an API plane that takes the
// connection and never answers, and a batch whose answer was lost.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "@zerg/db";
import { handle } from "../../../apps/api/src/server";
import { addFunction, addPerson, createWorkspace, enrolDevice } from "../../../apps/api/src/setup";
import zergExtension from "../extension/zerg";

const PACKAGE = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "zerg-review-"));
let api: ReturnType<typeof Bun.serve>;
let token: string;

beforeAll(async () => {
  api = Bun.serve({ port: 0, fetch: handle });
  const ws = await createWorkspace(sql, "Launcher Co");
  const p = await addPerson(sql, ws, { name: "asha", function_id: await addFunction(sql, ws, "Engineering") });
  token = (await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" })).token;
});
afterAll(async () => {
  await api.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

const clean = () => {
  const { ZERG_API_URL: _u, ZERG_KEY: _k, ZERG_HOME: _h, ...env } = process.env;
  return env as Record<string, string>;
};

test("OPS-launcher-path: the launcher works from a checkout whose path has a space in it", async () => {
  const checkout = join(tmp, "my checkout (zerg)", "harness");
  mkdirSync(checkout, { recursive: true });
  cpSync(join(PACKAGE, "src"), join(checkout, "src"), { recursive: true });
  cpSync(join(PACKAGE, "extension"), join(checkout, "extension"), { recursive: true });
  // a checkout brings its installed packages with it: the tracker, and what the extension imports
  symlinkSync(join(PACKAGE, "node_modules"), join(checkout, "node_modules"));
  const home = join(tmp, "home one");
  const p = Bun.spawn(["bun", join(checkout, "src", "cli.ts"), "login", "--url", api.url.toString().replace(/\/$/, ""), "--key", token], {
    env: { ...clean(), ZERG_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) console.error(out, err);
  expect(code).toBe(0);
  expect(out).toContain("Connected as");
  expect(existsSync(join(home, "agent", "extensions", "zerg", "index.ts"))).toBe(true);
  expect(existsSync(join(home, "agent", "APPEND_SYSTEM.md"))).toBe(true);
});

test("OPS-run-kill: asked to stop, the launcher passes it on to pi and waits for pi to end", async () => {
  // stands in for pi: ends in order when asked, and by itself after a few seconds so nothing is left behind
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), '#!/bin/sh\ntrap \'echo "pi: ended in order"; exit 0\' TERM\necho "pi: started"\ni=0\nwhile [ $i -lt 60 ]; do sleep 0.1; i=$((i+1)); done\necho "pi: nobody asked"\nexit 7\n');
  chmodSync(join(bin, "node"), 0o755);
  const p = Bun.spawn(["bun", join(PACKAGE, "src", "cli.ts"), "-p", "hello"], {
    env: { ...clean(), PATH: `${bin}:${process.env.PATH}`, ZERG_HOME: join(tmp, "home two"), ZERG_API_URL: "http://127.0.0.1:9", ZERG_KEY: "zk_KEY-1_x" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = p.stdout.getReader();
  let out = "";
  while (!out.includes("pi: started")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  p.kill("SIGTERM");
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  // the launcher's own exit is pi's: it did not die first and leave pi running
  expect(await p.exited).toBe(0);
  expect(out).toContain("pi: ended in order");
}, 15_000);

/** The extension's own handlers, connected to a stand-in API plane. */
function extensionAgainst(plane: ReturnType<typeof Bun.serve>, timeout_ms: number) {
  const on: Record<string, (event: any, ctx: any) => unknown> = {};
  const saved = { url: process.env.ZERG_API_URL, key: process.env.ZERG_KEY, timeout: process.env.ZERG_API_TIMEOUT_MS };
  process.env.ZERG_API_URL = plane.url.toString().replace(/\/$/, "");
  process.env.ZERG_KEY = "zk_KEY-1_x";
  process.env.ZERG_API_TIMEOUT_MS = String(timeout_ms);
  zergExtension({ on: (name: string, fn: any) => (on[name] = fn), registerCommand: () => {}, registerTool: () => {} } as any);
  const restore = () => {
    for (const [k, v] of [["ZERG_API_URL", saved.url], ["ZERG_KEY", saved.key], ["ZERG_API_TIMEOUT_MS", saved.timeout]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  };
  return { on, restore };
}
const answer = (v: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(v) }] } });
const ME = { harness_id: "HAR-1", harness_name: "h", function_id: "FUN-1", function_name: "f", person_id: "PER-1", device_id: "DEV-1" };

test("OPS-hung-plane-exit: an API plane that never answers costs a session one wait, not one per turn", async () => {
  let requests = 0;
  const plane = Bun.serve({ port: 0, idleTimeout: 0, fetch: () => (requests++, new Promise<Response>(() => {})) });
  const file = join(tmp, "hung.jsonl");
  writeFileSync(file, '{"type":"session"}\n{"n":1}\n');
  const { on, restore } = extensionAgainst(plane, 200);
  try {
    const ctx = { hasUI: false, sessionManager: { getSessionFile: () => file } };
    const started = Date.now();
    on.session_start!({}, ctx);
    for (let turn = 0; turn < 6; turn++) {
      on.turn_end!({}, ctx);
      on.agent_end!({}, ctx);
    }
    await on.session_shutdown!({}, ctx);
    // six turns used to mean a dozen waits of a whole timeout each before pi could exit
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(requests).toBeLessThanOrEqual(3);
  } finally {
    restore();
    await plane.stop(true);
  }
}, 20_000);

test("INTEG-06, OPS-append-duplicates: a batch that got no answer is sent again as it was, saying where the transcript stood", async () => {
  const stored: string[] = [];
  const appends: { lines: string[]; after: unknown }[] = [];
  let slow = true;
  const plane = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { params } = (await req.json()) as any;
      if (params.name === "whoami") return answer(ME);
      if (params.name === "session_start") return answer({ id: "SES-1" });
      if (params.name !== "session_append") return answer(params.name === "inbox" ? [] : {});
      const { lines, after } = params.arguments as { lines: string[]; after?: number };
      appends.push({ lines, after });
      // what the API plane does: the same lines after the same point are that batch, already stored
      const again = after !== undefined && JSON.stringify(stored.slice(after, after + lines.length)) === JSON.stringify(lines);
      const first = again ? after! + 1 : stored.length + 1;
      if (!again) stored.push(...lines);
      if (slow) {
        // stored, but the answer comes after the harness has stopped waiting for it
        slow = false;
        await Bun.sleep(700);
      }
      return answer({ id: "SES-1", first, last: first + lines.length - 1, ...(again ? { already_stored: true } : {}) });
    },
  });
  const file = join(tmp, "resend.jsonl");
  writeFileSync(file, '{"n":1}\n{"n":2}\n');
  const { on, restore } = extensionAgainst(plane, 300);
  try {
    const ctx = { hasUI: false, sessionManager: { getSessionFile: () => file } };
    on.session_start!({}, ctx);
    on.turn_end!({}, ctx);
    await Bun.sleep(900); // the first append timed out on the harness's side and was stored on the plane's
    expect(stored).toEqual(['{"n":1}', '{"n":2}']);

    appendFileSync(file, '{"n":3}\n{"n":4}\n');
    on.turn_end!({}, ctx);
    await on.session_shutdown!({}, ctx);
    expect(appends).toEqual([
      { lines: ['{"n":1}', '{"n":2}'], after: 0 },
      { lines: ['{"n":1}', '{"n":2}'], after: 0 }, // the same batch, not a bigger one that swallows it
      { lines: ['{"n":3}', '{"n":4}'], after: 2 },
    ]);
    expect(stored).toEqual(['{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}']);
  } finally {
    restore();
    await plane.stop(true);
  }
}, 20_000);
