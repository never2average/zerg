// Loaded by pi inside the zerg harness. Registers each session with the API
// plane, so it is owned by the active harness's TODO list and tagged with this device.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const url = process.env.ZERG_API_URL;
const key = process.env.ZERG_KEY;

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!r.ok) throw new Error(`zerg API plane answered ${r.status}: ${await r.text()}`);
  const { result, error } = (await r.json()) as any;
  if (error) throw new Error(error.message);
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

export default function (pi: ExtensionAPI) {
  if (!url || !key) return;
  let session: string | undefined;

  pi.on("session_start", async (_event, ctx) => {
    try {
      const [me, inbox] = await Promise.all([call("whoami"), call("inbox")]);
      session = (await call("session_start")).id;
      ctx.ui.notify(`zerg: ${me.harness_name} (${me.function_name}) · ${inbox.length} in inbox · session ${session}`, "info");
    } catch (e) {
      ctx.ui.notify(`zerg: not connected (${(e as Error).message})`, "error");
    }
  });

  pi.on("session_shutdown", async () => {
    if (!session) return;
    const id = session;
    session = undefined;
    await call("session_end", { id }).catch(() => {});
  });
}
