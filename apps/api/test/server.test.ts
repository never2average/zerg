// The server around the MCP surface: probes, limits, and starting and stopping as a process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "@zerg/db";
import { MAX_BODY_BYTES, createRateLimiter, handle } from "../src/server";
import { addFunction, addPerson, createWorkspace, enrolDevice } from "../src/setup";

const serverFile = new URL("../src/server.ts", import.meta.url).pathname;
let server: ReturnType<typeof Bun.serve>;
let token: string;

const post = (body: string | Uint8Array<ArrayBuffer>, key = token) =>
  fetch(`${server.url}mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
    body,
  });

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  const ws = await createWorkspace(sql, "Server Co");
  const p = await addPerson(sql, ws, { name: "dee", function_id: await addFunction(sql, ws, "Ops") });
  token = (await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" })).token;
});
afterAll(async () => {
  await server.stop(true);
});

test("/health and /ready answer without a key", async () => {
  expect((await fetch(`${server.url}health`)).status).toBe(200);
  const r = await fetch(`${server.url}ready`);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ready: true });
  expect((await fetch(`${server.url}nowhere`)).status).toBe(404);
});

test("a body over the limit is refused, whether or not its length is declared", async () => {
  const big = new Uint8Array(MAX_BODY_BYTES + 1).fill(120);
  const declared = await post(big);
  expect(declared.status).toBe(413);
  expect(((await declared.json()) as any).error).toMatch(/larger than/);
  // chunked: no content-length to check, so the limit has to hold while reading
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(big);
      c.close();
    },
  });
  const chunked = await fetch(`${server.url}mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: stream });
  expect(chunked.status).toBe(413);
  // and the key is checked first: without one the answer is 401, whatever the body
  expect((await post(big, "zk_KEY-1_nope")).status).toBe(401);
});

test("a body that is not JSON gets a parse error, and a real call still works", async () => {
  const bad = await post("{not json");
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as any).error.code).toBe(-32700);
  const ok = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }));
  expect(ok.status).toBe(200);
  expect(JSON.parse(((await ok.json()) as any).result.content[0].text).function_name).toBe("Ops");
});

test("the rate limiter counts per key and opens again when the window ends", () => {
  const allow = createRateLimiter(3, 1000);
  expect([1, 2, 3].map(() => allow("KEY-1", 0).ok)).toEqual([true, true, true]);
  expect(allow("KEY-1", 400)).toEqual({ ok: false, retry_after_s: 1 });
  expect(allow("KEY-2", 400).ok).toBe(true); // another key has its own count
  expect(allow("KEY-1", 1000).ok).toBe(true);
});

/** Start the API plane as its own process, the way production does. */
function start(env: Record<string, string | undefined>) {
  return Bun.spawn(["bun", serverFile], { env: { ...process.env, PORT: "0", ...env }, stdout: "pipe", stderr: "pipe" });
}

test("it will not start without its settings, and says which are missing", async () => {
  const child = start({ ZERG_GRANT_SECRET: "", ZERG_OBJECT_STORE_URL: "", S3_ACCESS_KEY_ID: "", S3_SECRET_ACCESS_KEY: "" });
  expect(await child.exited).toBe(1);
  const said = await new Response(child.stderr).text();
  for (const name of ["ZERG_GRANT_SECRET", "ZERG_OBJECT_STORE_URL", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) expect(said).toContain(`${name} is not set`);
});

test("as a process: logs one JSON line per request with no secrets, and stops cleanly on SIGTERM", async () => {
  // its settings are the suite's own (test/env.ts), handed down through the environment
  const child = start({});
  const lines: any[] = [];
  const reader = (async () => {
    let buffer = "";
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
      const parts = buffer.split("\n");
      buffer = parts.pop()!;
      for (const line of parts) if (line) lines.push(JSON.parse(line));
    }
  })();
  const until = async (found: () => unknown) => {
    for (let i = 0; i < 200 && !found(); i++) await Bun.sleep(25);
    return found();
  };
  const listening: any = await until(() => lines.find((l) => l.msg === "zerg API plane listening"));
  expect(listening).toBeTruthy();
  const url = listening.url as string;

  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "enums", arguments: { key: "no_such_enum" } } }),
  });
  expect(r.status).toBe(200);
  await fetch(url, { method: "POST", headers: { authorization: "Bearer zk_KEY-1_nope" }, body: "{}" });
  await until(() => lines.filter((l) => l.msg === "request").length >= 2);
  const [call, denied] = lines.filter((l) => l.msg === "request");
  expect(call).toMatchObject({ method: "POST", path: "/mcp", status: 200, rpc: "tools/call", tool: "enums", outcome: "refused" });
  expect(call.key).toMatch(/^KEY-/);
  expect(denied).toMatchObject({ status: 401 });
  // the key's secret and the call's arguments never reach the log
  const all = JSON.stringify(lines);
  // zk_<key id>_<secret>: the secret is everything after the second underscore
  expect(all).not.toContain(token.slice(token.indexOf("_", 3) + 1));
  expect(all).not.toContain("no_such_enum");

  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  await reader;
  expect(lines.at(-1).msg).toBe("stopped");
});
