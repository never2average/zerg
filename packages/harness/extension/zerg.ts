// Loaded by pi inside the zerg harness. It registers each session with the API
// plane (owned by the active harness's TODO list, tagged with this device),
// sends the session's transcript there as it grows, and adds the commands and
// status line a person uses to see who they are acting as.
//
// The launcher copies this file and the tracker package's one source file into
// the agent directory, so it must import nothing else from the repository.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { type State, Tracker, getActive, setActive } from "@zerg/tracker";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Api = { url: string; key: string };

/** The API plane answered and said no. Anything else thrown by call() means it could not be reached. */
export class Refused extends Error {}

/** How long one call may take, in milliseconds. ZERG_API_TIMEOUT_MS changes it, for a slow link. */
export const callTimeout = () => (Number(process.env.ZERG_API_TIMEOUT_MS) > 0 ? Number(process.env.ZERG_API_TIMEOUT_MS) : 10_000);
// After a call got no answer in time, work waiting to be sent is not tried again for half that long:
// each try would take a whole timeout, and a session must not pile those up behind one another.
// (A plane that refuses the connection or answers with an error does so at once, and is simply tried again.)
const downFor = () => callTimeout() / 2;
const timedOut = (e: unknown) => (e as Error)?.name === "TimeoutError";

/** One MCP tool call to the API plane. Bounded in time so a dead network never hangs the session. */
export async function call(api: Api, name: string, args: Record<string, unknown> = {}, timeoutMs = callTimeout()): Promise<any> {
  const r = await fetch(`${api.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${api.key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const body = await r.text();
    let reason = body;
    try {
      reason = JSON.parse(body).error ?? body;
    } catch {}
    throw new Error(`the API plane answered ${r.status}: ${typeof reason === "string" ? reason : JSON.stringify(reason)}`);
  }
  const { result, error } = (await r.json()) as any;
  if (error) throw new Refused(error.message);
  const text = result?.content?.[0]?.text ?? "";
  if (result?.isError) throw new Refused(text);
  return JSON.parse(text);
}

// One session_append call carries at most this much, so a long transcript
// goes up as several ordinary requests and not one huge one.
const BATCH_LINES = 200;
const BATCH_BYTES = 512 * 1024;
// The API plane takes lines up to this long. A longer one (an entry carrying an
// image, say) would be refused every time and hold up everything after it, so
// it is sent as a short note of what was left out.
const LINE_MAX = 1_000_000;

function fit(line: string): string {
  if (line.length <= LINE_MAX) return line;
  const head = /^\{"type":"([^"]{1,40})","id":"([^"]{1,40})"/.exec(line);
  return JSON.stringify({ type: "zerg_omitted", entry_type: head?.[1], entry_id: head?.[2], chars: line.length, reason: "longer than one transcript line may be" });
}

/**
 * The complete lines of a JSONL file after a byte offset, in batches. `end` is
 * the offset to remember once that batch has been accepted. A last line that
 * is still being written (no newline yet) is left for the next read.
 */
export function readNewLines(file: string, offset: number): { lines: string[]; end: number }[] {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return []; // pi creates the file with the first exchange; until then there is nothing to send
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= offset) return [];
    const buf = Buffer.alloc(size - offset);
    const got = readSync(fd, buf, 0, buf.length, offset);
    const batches: { lines: string[]; end: number }[] = [];
    let lines: string[] = [];
    let bytes = 0;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1 || nl >= got) break;
      const line = fit(buf.toString("utf8", start, nl).replace(/\r$/, ""));
      start = nl + 1;
      if (line.trim()) {
        lines.push(line);
        bytes += line.length;
      }
      if (lines.length >= BATCH_LINES || bytes >= BATCH_BYTES) {
        batches.push({ lines, end: offset + start });
        lines = [];
        bytes = 0;
      }
    }
    if (lines.length) batches.push({ lines, end: offset + start });
    return batches;
  } finally {
    closeSync(fd);
  }
}

type Tracked = NonNullable<State["mirror"]>;
type Me = { harness_id: string; harness_name: string; function_id: string; function_name: string; person_id: string | null; device_id: string | null };

const HEADINGS: Record<string, string> = {
  context_clarification: "Context clarifications",
  approach_approval: "Approach approvals",
  resource_consumption_approval: "Resource consumption approvals",
  resource_budget_crud: "Budget changes",
};

/** One line for a TODO summary as inbox and todo_list return it. */
function todoLine(t: any): string {
  const p = t.payload ?? {};
  const amount = p.amount ? `${p.amount.quantity} ${p.amount.unit?.value ?? ""} ` : "";
  const what: string =
    p.question ?? p.summary ?? (p.purpose ? `${amount}of ${p.resource}: ${p.purpose}` : undefined) ?? (p.op ? `${p.op} budget ${p.target ?? ""} ${p.reason ?? ""}` : "");
  const text = what.replace(/\s+/g, " ").trim();
  return `${t.id}  ${t.state}${t.blocking ? "  blocking" : ""}  ${text.length > 100 ? text.slice(0, 99) + "…" : text}`;
}

export default function (pi: ExtensionAPI) {
  const url = process.env.ZERG_API_URL;
  const key = process.env.ZERG_KEY;
  if (!url || !key) return;
  const api: Api = { url, key };
  const SWITCH_TOOL = "mcp__zerg__harness_switch";
  // set by the launcher; without it (a bare pi with this extension) nothing is kept locally
  const trackerDir = process.env.ZERG_HOME ? join(process.env.ZERG_HOME, "tracker") : undefined;
  // the harness this device last acted as, so its tracker can be read when the plane cannot say who we are
  let lastHarness: string | undefined;

  let me: Me | undefined;
  let inbox: number | undefined;
  // the platform session this pi session is registered as, and the harness that owns it
  let session: { id: string; harness_id: string } | undefined;
  let file: string | undefined;
  let sent = 0; // bytes of the session file the API plane has accepted
  let stored = 0; // id of the last line the API plane is known to hold for this session
  // A batch that was sent and never answered: it may be stored or not. It is sent again exactly as it
  // was, saying where the stored transcript ended before it, so the API plane can tell and not store it twice.
  let unsure: { lines: string[]; end: number } | undefined;
  let ui: ExtensionContext | undefined;
  let downUntil = 0;
  let progress = Date.now(); // when the API plane last accepted something
  const waiting = { flush: false, refresh: false };

  // Everything that talks to the API plane about this session runs one after
  // another on this chain. Nothing in the session waits for it except shutdown.
  let chain: Promise<void> = Promise.resolve();
  const queue = (job: () => Promise<void>): Promise<void> => (chain = chain.then(job).catch(() => {}));

  /**
   * Work that keeps the platform up to date as the session goes: at most one of
   * each kind waits its turn (a second request for the same thing adds nothing),
   * and none is tried while the API plane is known to be out of reach.
   */
  function soon(kind: "flush" | "refresh", job: () => Promise<void>) {
    if (waiting[kind]) return;
    waiting[kind] = true;
    void queue(async () => {
      waiting[kind] = false;
      if (Date.now() < downUntil) return;
      try {
        await job();
      } catch (e) {
        if (timedOut(e)) downUntil = Date.now() + downFor();
        throw e;
      }
    });
  }

  function showStatus() {
    if (!ui?.hasUI) return;
    try {
      ui.ui.setStatus("zerg", me ? `${me.harness_name} · ${me.function_name} · inbox ${inbox ?? "?"}` : "zerg: not connected");
    } catch {
      // the context goes stale when pi replaces the session; the next session_start sets it again
    }
  }

  async function refresh() {
    try {
      const [who, items, todos] = await Promise.all([call(api, "whoami"), call(api, "inbox"), call(api, "todo_list", { open_only: true })]);
      me = who;
      inbox = items.length;
      lastHarness = who.harness_id;
      if (trackerDir) {
        try {
          new Tracker(trackerDir, who.harness_id).setMirror({ as_of: new Date().toISOString(), harness_name: who.harness_name, function_name: who.function_name, todos, inbox: items });
          setActive(trackerDir, who.harness_id);
        } catch {
          // a full or read-only disk must not disturb the session
        }
      }
    } catch (e) {
      // a refusal still came from a reachable plane, so who we are has not changed
      if (!(e instanceof Refused)) me = undefined;
      if (timedOut(e)) downUntil = Date.now() + downFor();
      showStatus();
      return;
    }
    showStatus();
    await sendOutbox();
  }

  /** The tracker of the harness in use: the one the platform named, else the one this device last acted as. */
  function tracker(): Tracker | undefined {
    if (!trackerDir) return undefined;
    const id = me?.harness_id ?? lastHarness ?? getActive(trackerDir);
    return id ? new Tracker(trackerDir, id) : undefined;
  }

  /** Raise what was queued while the platform was out of reach, and tell the person what became of it. */
  async function sendOutbox() {
    const t = tracker();
    if (!t || !me || !t.read().outbox.some((q) => !q.refused)) return;
    const r = await t.drain(
      async (args) => (await call(api, "todo_raise", args)).id,
      (e) => e instanceof Refused,
    );
    const lines = [
      ...r.sent.map((s) => `zerg: raised ${s.todo} (queued as ${s.queued})`),
      ...r.refused.map((q) => `zerg: the platform refused ${q.id}: ${q.refused}. It stays in /outbox until you drop it.`),
    ];
    if (lines.length && ui?.hasUI) {
      try {
        ui.ui.notify(lines.join("\n"), r.refused.length ? "warning" : "info");
      } catch {}
    }
    if (r.sent.length) soon("refresh", refresh);
  }

  async function open() {
    const who: Me = await call(api, "whoami");
    me = who;
    session = { id: (await call(api, "session_start")).id, harness_id: who.harness_id };
    stored = 0;
    progress = Date.now();
  }

  async function append(batch: { lines: string[]; end: number }) {
    const r = await call(api, "session_append", { id: session!.id, lines: batch.lines, after: stored });
    stored = r.last;
    sent = batch.end;
    unsure = undefined;
    progress = Date.now();
  }

  async function deliver(batch: { lines: string[]; end: number }) {
    unsure = batch;
    try {
      await append(batch);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      // The active harness belongs to the person, so it can change under us
      // (another device, or the model calling harness_switch). A session is
      // owned by one harness: carry on in a new one under the current harness.
      const who: Me = await call(api, "whoami");
      if (who.harness_id === session!.harness_id) throw e;
      session = undefined;
      await open();
      await append(batch);
    }
  }

  /** Send what the session file has gained. Whatever is not accepted stays pending for the next flush. */
  async function flush() {
    if (!session) await open();
    if (!file) return;
    if (unsure) await deliver(unsure);
    for (const batch of readNewLines(file, sent)) await deliver(batch);
  }

  /** Send the rest and end the platform session. If the plane cannot be reached the session is left open there. */
  async function close() {
    if (!session) return;
    await flush();
    const id = session.id;
    session = undefined;
    await call(api, "session_end", { id });
    progress = Date.now();
  }

  pi.on("session_start", (_event, ctx) => {
    ui = ctx;
    file = ctx.sessionManager.getSessionFile() ?? undefined;
    sent = 0;
    stored = 0;
    unsure = undefined;
    session = undefined;
    void queue(async () => {
      try {
        await open();
        await refresh();
        if (ctx.hasUI) ctx.ui.notify(`zerg: ${me!.harness_name} (${me!.function_name}) · ${inbox ?? "?"} in inbox · session ${session!.id}`, "info");
      } catch (e) {
        showStatus();
        if (ctx.hasUI) ctx.ui.notify(`zerg: not connected (${(e as Error).message}). Work goes on; the transcript is sent when the API plane is back.`, "warning");
      }
    });
  });

  // not awaited: a slow or absent API plane must never hold up a turn
  pi.on("turn_end", () => {
    soon("flush", flush);
  });
  pi.on("agent_end", () => {
    soon("flush", flush);
    soon("refresh", refresh);
  });

  // The model can switch harness itself. The transcript so far belongs to the
  // harness it was produced under, so close that session before the switch runs.
  pi.on("tool_call", async (event) => {
    if (event.toolName === SWITCH_TOOL) await queue(close);
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== SWITCH_TOOL) return;
    void queue(open);
    soon("refresh", refresh);
  });

  // One attempt to send the rest and end the session, and it must not keep the program from exiting:
  // it is given up once the API plane has accepted nothing for longer than a call may take. What was
  // not sent is still in the session file.
  pi.on("session_shutdown", async () => {
    progress = Date.now();
    let poll: ReturnType<typeof setInterval> | undefined;
    const gaveUp = new Promise<void>((resolve) => {
      poll = setInterval(() => Date.now() - progress > callTimeout() + 1_000 && resolve(), 100);
    });
    await Promise.race([queue(close), gaveUp]);
    clearInterval(poll);
    file = undefined;
  });

  const report = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info") => {
    // print and JSON modes have no notifications; stderr keeps stdout clean for the answer
    if (ctx.hasUI) ctx.ui.notify(text, level);
    else console.error(text);
  };
  const failed = (ctx: ExtensionContext, e: unknown) => report(ctx, `zerg: ${(e as Error).message}`, "error");

  /** The mirror for the harness in use, when the API plane could not be reached (a refusal is an answer, not an outage). */
  function tracked(e: unknown): Tracked | undefined {
    if (e instanceof Refused) return undefined;
    const t = tracker();
    const m = t?.read().mirror;
    return m ? m : undefined;
  }
  const stale = (t: Tracked) => `The API plane is out of reach. This is this device's copy for ${t.harness_name} from ${t.as_of}; it may be out of date.`;
  const inboxLines = (items: any[]) => items.map((t) => `${todoLine(t)}  (${t.type}, from ${t.raised_by})`);
  function todoLines(list: Record<string, any[]>): string[] {
    const out: string[] = [];
    for (const [type, items] of Object.entries(list)) {
      out.push(`${HEADINGS[type] ?? type} (${items.length})`);
      for (const t of items) out.push(`  ${todoLine(t)}  (to ${t.to})`);
    }
    return out;
  }

  pi.registerCommand("whoami", {
    description: "The harness you are acting as, its function, and this device",
    handler: async (_args, ctx) => {
      try {
        me = await call(api, "whoami");
        showStatus();
        report(
          ctx,
          [
            `Harness   ${me!.harness_name} (${me!.harness_id})`,
            `Function  ${me!.function_name} (${me!.function_id})`,
            `Person    ${me!.person_id ?? "none: a background agent"}`,
            `Device    ${me!.device_id ?? "none"}`,
            `API plane ${api.url}`,
            `Session   ${session?.id ?? "not registered yet"}`,
          ].join("\n"),
        );
      } catch (e) {
        failed(ctx, e);
      }
    },
  });

  pi.registerCommand("inbox", {
    description: "Open TODOs other harnesses have addressed to your function",
    handler: async (_args, ctx) => {
      try {
        const items: any[] = await call(api, "inbox");
        inbox = items.length;
        showStatus();
        if (!items.length) return report(ctx, "Inbox is empty: nothing is waiting on your function.");
        report(ctx, [`Inbox: ${items.length} waiting on your function, oldest first`, ...inboxLines(items)].join("\n"));
      } catch (e) {
        const t = tracked(e);
        if (!t) return failed(ctx, e);
        report(ctx, [stale(t), `Inbox: ${t.inbox.length} waiting on your function, oldest first`, ...inboxLines(t.inbox)].join("\n"), "warning");
      }
    },
  });

  pi.registerCommand("todos", {
    description: "Your active harness's open TODOs, under the four headings (/todos all includes finished ones)",
    handler: async (args, ctx) => {
      try {
        const all = args.trim() === "all";
        const list: Record<string, any[]> = await call(api, "todo_list", { open_only: !all });
        report(ctx, todoLines(list).join("\n"));
      } catch (e) {
        const t = tracked(e);
        if (!t) return failed(ctx, e);
        report(ctx, [stale(t), ...todoLines(t.todos)].join("\n"), "warning");
      }
    },
  });

  const noTracker = "Nothing is kept on this device: the harness was not started by the zerg launcher.";
  const noteLines = (s: State, all: boolean) =>
    s.notes.filter((n) => all || !n.done_at).map((n) => `${n.id}  ${n.done_at ? "done" : "open"}  ${n.text}`);
  const outboxLines = (s: State) =>
    s.outbox.map((q) => `${q.id}  ${q.refused ? `refused: ${q.refused}` : "waiting"}  ${todoLine({ id: "", state: "", payload: (q.args as any).payload }).trim()}`);

  pi.registerCommand("notes", {
    description: "This harness's own working notes, kept on this device only (/notes all includes finished ones)",
    handler: async (args, ctx) => {
      const t = tracker();
      if (!t) return report(ctx, noTracker, "warning");
      const lines = noteLines(t.read(), args.trim() === "all");
      report(ctx, lines.length ? ["Notes on this device (never sent to the platform)", ...lines].join("\n") : "No open notes on this device.");
    },
  });

  pi.registerCommand("outbox", {
    description: "TODOs waiting to be raised when the API plane is back (/outbox drop <id> removes one)",
    handler: async (args, ctx) => {
      const t = tracker();
      if (!t) return report(ctx, noTracker, "warning");
      const [verb, id] = args.trim().split(/\s+/);
      if (verb === "drop" && id) return report(ctx, t.unqueue(id) ? `Dropped ${id}.` : `Nothing queued as ${id}.`);
      const lines = outboxLines(t.read());
      report(ctx, lines.length ? ["Outbox: not yet raised on the platform", ...lines].join("\n") : "Outbox is empty.");
    },
  });

  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

  pi.registerTool({
    name: "local_notes",
    label: "Local notes",
    description:
      "Your own working list for this harness, kept on this device and never sent to the platform. Use it to track steps of your own work. Anything you need from another function is not a note: raise a TODO for it.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("add"), Type.Literal("done"), Type.Literal("remove"), Type.Literal("list")]),
      text: Type.Optional(Type.String({ description: "For add: the note." })),
      id: Type.Optional(Type.String({ description: "For done and remove: the note id, e.g. N3." })),
    }),
    async execute(_id, params) {
      const t = tracker();
      if (!t) return text(noTracker);
      if (params.action === "add") {
        if (!params.text?.trim()) return text("Give the note's text.");
        return text(`Noted as ${t.addNote(params.text.trim()).id}.`);
      }
      if (params.action === "done") return text(params.id && t.finishNote(params.id) ? `${params.id} is done.` : `No open note ${params.id ?? ""}.`);
      if (params.action === "remove") return text(params.id && t.removeNote(params.id) ? `Removed ${params.id}.` : `No note ${params.id ?? ""}.`);
      const lines = noteLines(t.read(), true);
      return text(lines.length ? lines.join("\n") : "No notes.");
    },
  });

  pi.registerTool({
    name: "todo_raise_later",
    label: "Raise TODO later",
    description:
      "Only when the zerg server cannot be reached: keep a TODO on this device to be raised, unchanged, as soon as it is back. Takes the same arguments as todo_raise. It is not raised yet, so nothing is approved or answered: do not act as if it were.",
    parameters: Type.Object({
      type: Type.Union([Type.Literal("context_clarification"), Type.Literal("approach_approval"), Type.Literal("resource_consumption_approval"), Type.Literal("resource_budget_crud")]),
      to: Type.Optional(Type.String({ description: "Function to ask, where todo_raise needs it." })),
      payload: Type.Record(Type.String(), Type.Unknown()),
      initiatives: Type.Optional(Type.Array(Type.String())),
      blocking: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const t = tracker();
      if (!t) return text(noTracker);
      // if the platform answers after all, raise it for real: a queued TODO must never shadow a live one
      try {
        const todo = await call(api, "todo_raise", params);
        soon("refresh", refresh);
        return text(`The platform was reachable, so this was raised now as ${todo.id}.`);
      } catch (e) {
        if (e instanceof Refused) return text(`The platform refused this TODO, so it was not queued: ${e.message}`);
      }
      const q = t.queue(params);
      return text(`Queued as ${q.id}. It will be raised when the platform is back; until then it is not raised.`);
    },
  });

  pi.registerCommand("switch", {
    description: "Make another harness from the library your active one (/switch, or /switch <harness id or name>)",
    handler: async (args, ctx) => {
      try {
        const library: any[] = await call(api, "harness_library");
        const options = library.filter((h) => h.can_switch && !h.active);
        if (!options.length) return report(ctx, "There is no other harness in the library that you may switch to.");
        const label = (h: any) => `${h.name} · ${h.function_name} · ${h.open_todos} open · ${h.id}`;
        const want = args.trim().toLowerCase();
        let target: any;
        if (want) {
          target = options.find((h) => h.id.toLowerCase() === want || h.name.toLowerCase() === want);
          if (!target) return report(ctx, `"${args.trim()}" is not a harness you may switch to. You may switch to:\n${options.map(label).join("\n")}`, "error");
        } else if (ctx.hasUI) {
          const choice = await ctx.ui.select("Switch to which harness?", options.map(label));
          if (!choice) return;
          target = options.find((h) => label(h) === choice);
        } else return report(ctx, `Say which one: /switch <harness id or name>\n${options.map(label).join("\n")}`);

        await ctx.waitForIdle();
        // the transcript so far stays with the harness it was produced under
        await queue(close);
        try {
          await call(api, "harness_switch", { harness: target.id });
        } finally {
          // also after a refused switch: the old session is closed, so register again as whoever we now are
          await queue(open);
          await refresh();
        }
        report(
          ctx,
          `Now acting as ${me!.harness_name} (${me!.harness_id}) for ${me!.function_name}. ${inbox ?? "?"} in its inbox. ` +
            `Its TODO list and sessions are yours; this conversation continues as session ${session?.id ?? "(not registered yet)"}.`,
        );
      } catch (e) {
        failed(ctx, e);
      }
    },
  });
}
