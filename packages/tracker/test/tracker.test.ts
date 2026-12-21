import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tracker, clear, getActive, setActive } from "../src/index";

const dir = join(mkdtempSync(join(tmpdir(), "zerg-tracker-")), "tracker");
afterAll(() => rmSync(join(dir, ".."), { recursive: true, force: true }));
class No extends Error {}
const isNo = (e: unknown) => e instanceof No;

test("notes stay on the device and survive a refresh of the mirror", () => {
  const t = new Tracker(dir, "ACC-1");
  const a = t.addNote("check the eval set size");
  const b = t.addNote("ask finance about prepay");
  expect([a.id, b.id]).toEqual(["N1", "N2"]);
  t.setMirror({ as_of: "2026-12-21T00:00:00.000Z", harness_name: "h", function_name: "f", todos: {}, inbox: [] });
  expect(t.finishNote("N1")!.done_at).toBeDefined();
  expect(t.finishNote("N1")).toBeUndefined(); // already done
  expect(t.removeNote("N2")).toBe(true);
  const s = new Tracker(dir, "ACC-1").read();
  expect(s.notes.map((n) => n.id)).toEqual(["N1"]);
  expect(s.mirror!.harness_name).toBe("h");
  expect(statSync(join(dir, "ACC-1.json")).mode & 0o777).toBe(0o600);
  // each harness has its own file
  expect(new Tracker(dir, "ACC-2").read().notes).toEqual([]);
});

test("the outbox is sent in order, stops when the platform is out of reach, and keeps what was refused", async () => {
  const t = new Tracker(dir, "ACC-3");
  for (const q of ["one", "two", "three", "four"]) t.queue({ type: "context_clarification", payload: { question: q } });
  const tried: string[] = [];
  let reachable = false;
  const send = async (args: any) => {
    const q = args.payload.question as string;
    tried.push(q);
    if (!reachable) throw new Error("connection refused");
    if (q === "two") throw new No("say which function to ask");
    return `TODO-${q}`;
  };

  let r = await t.drain(send, isNo);
  expect(tried).toEqual(["one"]); // nothing after the first failure is attempted
  expect(r).toMatchObject({ sent: [], refused: [], waiting: 4 });

  reachable = true;
  r = await t.drain(send, isNo);
  expect(r.sent.map((s) => s.todo)).toEqual(["TODO-one", "TODO-three", "TODO-four"]);
  expect(r.refused.map((q) => q.refused)).toEqual(["say which function to ask"]);
  expect(r.waiting).toBe(0);

  // the refused one is kept to be shown, and is never sent again
  tried.length = 0;
  await t.drain(send, isNo);
  expect(tried).toEqual([]);
  expect(t.read().outbox.map((q) => q.id)).toEqual(["Q2"]);
  expect(t.unqueue("Q2")).toBe(true);
});

test("a TODO accepted before a crash is not sent again", async () => {
  const t = new Tracker(dir, "ACC-4");
  t.queue({ n: 1 });
  t.queue({ n: 2 });
  let calls = 0;
  await t
    .drain(async () => {
      if (++calls === 2) throw new Error("network gone");
      return "TODO-1";
    }, isNo);
  expect(t.read().outbox.map((q) => q.args.n)).toEqual([2]);
});

test("the active harness is remembered, and clear forgets everything", () => {
  setActive(dir, "ACC-1");
  expect(getActive(dir)).toBe("ACC-1");
  clear(dir);
  expect(getActive(dir)).toBeUndefined();
  expect(new Tracker(dir, "ACC-1").read().notes).toEqual([]);
});
