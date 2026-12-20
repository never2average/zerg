// API plane: the only path to stored state. Serves MCP over streamable HTTP.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { sql } from "@zerg/db";
import { IdentityError, authenticate } from "@zerg/identity";
import { ZodError } from "zod";
import { type Actor, Refusal } from "./common";
import { tools } from "./tools";

function mcpFor(actor: Actor) {
  const server = new McpServer({ name: "zerg", version: "0.0.0" });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.input as any, annotations: { readOnlyHint: !!tool.readOnly } },
      async (args: unknown) => {
        try {
          const result = await tool.run(sql, actor, args ?? {});
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (e) {
          // refusals are the platform talking to the harness; anything else is a bug
          if (e instanceof Refusal || e instanceof IdentityError) return { isError: true, content: [{ type: "text" as const, text: e.message }] };
          if (e instanceof ZodError) return { isError: true, content: [{ type: "text" as const, text: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }] };
          console.error(`[${tool.name}]`, e);
          return { isError: true, content: [{ type: "text" as const, text: "internal error" }] };
        }
      },
    );
  }
  return server;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health") return json(200, { ok: true });
  if (url.pathname !== "/mcp") return json(404, { error: "not found" });

  let actor: Actor;
  try {
    actor = await authenticate(sql, req.headers.get("authorization")?.replace(/^Bearer\s+/i, ""));
  } catch (e) {
    if (e instanceof IdentityError) return json(401, { error: e.message }, { "www-authenticate": "Bearer" });
    throw e;
  }
  // stateless: one server per request, so a switch of harness takes effect on the next call
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = mcpFor(actor);
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    queueMicrotask(() => void server.close());
  }
}

if (import.meta.main) {
  for (const name of ["ZERG_GRANT_SECRET", "ZERG_OBJECT_STORE_URL"]) if (!process.env[name]) throw new Error(`${name} is not set`);
  const server = Bun.serve({ port: Number(process.env.PORT ?? 8787), fetch: handle });
  console.log(`zerg API plane on ${server.url}mcp`);
}
