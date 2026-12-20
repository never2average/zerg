// API plane: the only path to stored state. Serves MCP over streamable HTTP.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { POOL_MAX, sql } from "@zerg/db";
import { IdentityError, authenticate } from "@zerg/identity";
import { ZodError } from "zod";
import { type Actor, Refusal } from "./common";
import { tools } from "./tools";

/** Largest request body accepted. A tool call is JSON text; section content is the biggest thing in one. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Requests one key may make per window. An MCP client spends about three requests per tool call. */
export const RATE_LIMIT = { limit: 1200, window_ms: 60_000 };
const READY_TIMEOUT_MS = 2_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;

/** What one request log line carries. Never a token, a header or anything from the body but method and tool name. */
type Note = { key?: string; harness?: string; workspace?: string; rpc?: string; tool?: string; outcome?: string };

const log = (level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}) =>
  console[level === "error" ? "error" : "log"](JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));

/**
 * Fixed-window request counter, kept in this process's memory.
 * Memory and not Postgres because the limit protects the server, it is not a
 * stored value anyone reads back, and counting in Postgres would add a write to
 * every request. The cost: each API process counts on its own, so with N
 * processes behind a load balancer a key gets up to N times the limit.
 */
export function createRateLimiter(limit: number, window_ms: number) {
  const windows = new Map<string, { start: number; count: number }>();
  return (id: string, now = Date.now()): { ok: boolean; retry_after_s: number } => {
    let w = windows.get(id);
    if (!w || now - w.start >= window_ms) {
      // drop finished windows before the map can grow without bound (run keys come and go)
      if (windows.size > 10_000) for (const [k, v] of windows) if (now - v.start >= window_ms) windows.delete(k);
      w = { start: now, count: 0 };
      windows.set(id, w);
    }
    w.count++;
    return { ok: w.count <= limit, retry_after_s: Math.max(1, Math.ceil((w.start + window_ms - now) / 1000)) };
  };
}
const allow = createRateLimiter(RATE_LIMIT.limit, RATE_LIMIT.window_ms);

/** Thrown by a gate whose line is full. */
export class Busy extends Error {}

/**
 * Lets at most `size` pieces of work run at a time; the rest wait their turn
 * in arrival order, up to `max_waiting`, past which the caller is told to come back.
 */
export function createGate(size: number, max_waiting: number) {
  let free = size;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else {
      if (waiting.length >= max_waiting) throw new Busy();
      // the slot is handed over by whoever finishes, so `free` is not touched here
      await new Promise<void>((go) => waiting.push(go));
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

/**
 * Everything that talks to Postgres for a request runs through this gate. Each
 * piece of work holds one connection at a time, so with fewer pieces running
 * than the pool has connections, a query never has to wait for one. That wait
 * is what must not happen: Bun's client, asked for more than the pool holds,
 * has been seen handing one query another query's rows, and leaving others
 * unanswered. Two connections stay outside the gate for /ready and shutdown.
 */
export const DB_SLOTS = POOL_MAX - 2;
const withDb = createGate(DB_SLOTS, 2000);

/** Postgres ended the transaction to break a deadlock or a write conflict: nothing was stored, and running it again is safe. */
const isRetryable = (e: unknown) => ["40P01", "40001"].includes((e as { errno?: string })?.errno ?? "");

function mcpFor(actor: Actor, note: Note) {
  const server = new McpServer({ name: "zerg", version: "0.0.0" });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.input as any, annotations: { readOnlyHint: !!tool.readOnly } },
      async (args: unknown) => {
        try {
          let result: unknown;
          try {
            result = await tool.run(sql, actor, args ?? {});
          } catch (e) {
            if (!isRetryable(e)) throw e;
            // the other transaction has finished or will be waited for this time; once more is enough in practice
            result = await tool.run(sql, actor, args ?? {});
          }
          note.outcome = "ok";
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (e) {
          // refusals are the platform talking to the harness; anything else is a bug
          if (e instanceof Refusal || e instanceof IdentityError) {
            note.outcome = "refused";
            return { isError: true, content: [{ type: "text" as const, text: e.message }] };
          }
          if (e instanceof ZodError) {
            note.outcome = "invalid";
            return { isError: true, content: [{ type: "text" as const, text: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }] };
          }
          if (isRetryable(e)) {
            note.outcome = "conflict";
            return { isError: true, content: [{ type: "text" as const, text: "another call was changing the same records at the same moment, and nothing of yours was stored: make the same call again" }] };
          }
          note.outcome = "error";
          // the arguments are left out: they are the caller's payload
          log("error", "tool failed", { tool: tool.name, key: actor.key_id, error: (e as Error).message, stack: (e as Error).stack });
          return { isError: true, content: [{ type: "text" as const, text: "internal error" }] };
        }
      },
    );
  }
  return server;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const busy = () => json(503, { error: "the platform has more requests waiting than it will queue: retry in a moment" }, { "retry-after": "1" });

const tooLarge = () => json(413, { error: `request body is larger than ${MAX_BODY_BYTES} bytes: send less in one call` });

/**
 * Read the body to its end, keeping it only while it is within the limit: past
 * that, the rest is counted and dropped, so an oversized upload is never held
 * in memory. It is still read to the end, because bytes left unread stay on the
 * connection and stall the client's next request on it. How much can arrive at
 * all is capped by the server's own maxRequestBodySize.
 */
async function readBody(req: Request): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  let chunks: Uint8Array[] | null = [];
  let size = 0;
  for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) chunks = null;
    chunks?.push(chunk);
  }
  return chunks && Buffer.concat(chunks);
}

// set on SIGTERM: /ready turns 503 so a load balancer stops sending work here
let draining = false;

async function ready(): Promise<Response> {
  if (draining) return json(503, { ready: false, reason: "shutting down" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sql`select 1`,
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${READY_TIMEOUT_MS} ms`)), READY_TIMEOUT_MS))),
    ]);
    return json(200, { ready: true });
  } catch (e) {
    log("warn", "not ready", { error: (e as Error).message });
    return json(503, { ready: false, reason: "postgres is not reachable" });
  } finally {
    clearTimeout(timer);
  }
}

async function route(req: Request, note: Note): Promise<Response> {
  const url = new URL(req.url);
  // liveness: this process answers. It says nothing about Postgres; that is /ready
  if (url.pathname === "/health") return json(200, { ok: true });
  if (url.pathname === "/ready") return ready();
  if (url.pathname !== "/mcp") return json(404, { error: "not found" });

  let actor: Actor;
  try {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    actor = await withDb(() => authenticate(sql, token));
  } catch (e) {
    if (e instanceof IdentityError) return json(401, { error: e.message }, { "www-authenticate": "Bearer" });
    if (e instanceof Busy) return busy();
    throw e;
  }
  note.key = actor.key_id;
  note.harness = actor.harness_id;
  note.workspace = actor.workspace_id;

  // counted per key and only once the key is proven, so nobody can spend another key's allowance
  const rate = allow(actor.key_id);
  if (!rate.ok)
    return json(
      429,
      { error: `too many requests for this key: at most ${RATE_LIMIT.limit} per ${RATE_LIMIT.window_ms / 1000} s. Retry in ${rate.retry_after_s} s.` },
      { "retry-after": String(rate.retry_after_s) },
    );

  let parsedBody: unknown;
  if (req.method === "POST") {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return tooLarge();
    const body = await readBody(req);
    if (!body) return tooLarge();
    try {
      parsedBody = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return json(400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error: the body is not JSON" }, id: null });
    }
    const first: any = Array.isArray(parsedBody) ? parsedBody[0] : parsedBody;
    if (typeof first?.method === "string") note.rpc = first.method;
    if (first?.method === "tools/call" && typeof first.params?.name === "string") note.tool = first.params.name;
  }

  // stateless: one server per request, so a switch of harness takes effect on the next call
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = mcpFor(actor, note);
  await server.connect(transport);
  try {
    // with enableJsonResponse the transport answers only once the tool has run, so the slot is held for all of its queries
    return await withDb(() => transport.handleRequest(req, { parsedBody }));
  } catch (e) {
    if (e instanceof Busy) return busy();
    throw e;
  } finally {
    queueMicrotask(() => void server.close());
  }
}

/**
 * An answer can be decided before the body was read (a bad key, too many
 * requests, a declared length over the limit). Read the body off before
 * answering, for the reason given at readBody.
 */
async function answer(req: Request, note: Note): Promise<Response> {
  const res = await route(req, note);
  if (req.body && !req.bodyUsed) await readBody(req).catch(() => null);
  return res;
}

/** The request handler on its own, for tests and anything else that serves it without request logs. */
export const handle = (req: Request): Promise<Response> => answer(req, {});

/** The handler with one JSON log line per request: who, what, how it ended, how long it took. */
export async function handleLogged(req: Request): Promise<Response> {
  const started = performance.now();
  const note: Note = {};
  let status = 500;
  try {
    const res = await answer(req, note);
    status = res.status;
    return res;
  } catch (e) {
    log("error", "request failed", { error: (e as Error).message, stack: (e as Error).stack });
    return json(500, { error: "internal error" });
  } finally {
    const path = new URL(req.url).pathname;
    // probes arrive every few seconds; a line for each would bury everything else
    if (status >= 400 || (path !== "/health" && path !== "/ready"))
      log(status >= 500 ? "error" : "info", "request", { method: req.method, path, status, ms: Math.round(performance.now() - started), ...note });
  }
}

if (import.meta.main) {
  // DATABASE_URL is checked by @zerg/db as it loads, before this line
  // the S3 key pair is what session transcripts are written with; without it the first append would fail
  const missing = ["ZERG_GRANT_SECRET", "ZERG_OBJECT_STORE_URL", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"].filter((name) => !process.env[name]);
  const port = Number(process.env.PORT ?? 8787);
  const problems = [
    ...missing.map((name) => `${name} is not set`),
    ...(Number.isInteger(port) && port >= 0 && port < 65536 ? [] : [`PORT="${process.env.PORT}" is not a port number`]),
  ];
  if (problems.length) {
    console.error(`zerg API plane cannot start: ${problems.join("; ")}. See .env.example.`);
    process.exit(1);
  }

  const server = Bun.serve({
    port,
    // second line of defence: Bun refuses a larger body before the handler reads any of it
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: handleLogged,
    error: (e) => {
      log("error", "request failed", { error: e.message, stack: e.stack });
      return json(500, { error: "internal error" });
    },
  });
  log("info", "zerg API plane listening", { url: `${server.url}mcp` });

  const shutdown = async (signal: string) => {
    if (draining) return;
    draining = true;
    log("info", "shutting down: finishing requests in flight", { signal });
    // a request that never ends must not keep the process alive past its grace period
    setTimeout(() => {
      log("error", "shutdown timed out, exiting with requests still open");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    await server.stop();
    await sql.end();
    log("info", "stopped");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
