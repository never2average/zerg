// Stands in for the model in the end-to-end check: a background "agent" that
// uses the run's key to ask the API plane who it is and what is in its
// function's inbox, keeps a two-line transcript of that as a session, then
// prints what it found as one JSON line.
// The compute area runs it when ZERG_AGENT_CMD=["bun","/app/scripts/stub-agent.ts"].
const { ZERG_API_URL, ZERG_KEY, ZERG_RUN_ID } = process.env;
if (!ZERG_API_URL || !ZERG_KEY) {
  console.error("ZERG_API_URL and ZERG_KEY are not set: this is meant to be started by the compute area");
  process.exit(2);
}

async function call(tool: string, input: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(`${ZERG_API_URL}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ZERG_KEY}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: input } }),
  });
  if (!r.ok) throw new Error(`${tool}: HTTP ${r.status} ${await r.text()}`);
  const result = ((await r.json()) as any).result;
  if (result.isError) throw new Error(`${tool}: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
}

const me = await call("whoami");
const inbox = await call("inbox");
const session = await call("session_start");
await call("session_append", { id: session.id, lines: [JSON.stringify({ type: "prompt", text: process.argv.at(-1) }), JSON.stringify({ type: "inbox", todos: inbox.length })] });
await call("session_end", { id: session.id });
console.log(
  JSON.stringify({
    run: ZERG_RUN_ID,
    harness: me.harness_id,
    function: me.function_name,
    person: me.person_id,
    device: me.device_id,
    inbox: inbox.map((t: { id: string }) => t.id),
    session: session.id,
    prompt: process.argv.at(-1),
  }),
);

// makes this file a module, which top-level await needs
export {};
