// The local TODO list tracker: what one device keeps for each harness it acts as.
//
//   mirror   the harness's TODO list and its function's inbox, as the API plane last gave them
//   notes    working items the harness keeps for itself; they never leave the device
//   outbox   TODOs raised while the API plane was out of reach, sent when it is back
//
// The platform stays the source of truth for TODOs. This file is one JSON file
// per harness, readable only by the user. It imports nothing outside Node, so
// the harness can carry it into pi's extension directory as a single file.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Mirror = { as_of: string; harness_name: string; function_name: string; todos: Record<string, any[]>; inbox: any[] };
export type Note = { id: string; text: string; created_at: string; done_at?: string };
export type Queued = {
  id: string;
  queued_at: string;
  /** Arguments for the API plane's todo_raise, exactly as they will be sent. */
  args: Record<string, unknown>;
  /** Set when the API plane answered and said no. A refused TODO is kept for the person to see, and not sent again. */
  refused?: string;
};
export type State = { harness_id: string; mirror?: Mirror; notes: Note[]; outbox: Queued[]; next: number };

export type Drained = { sent: { queued: string; todo: string }[]; refused: Queued[]; waiting: number };

export class Tracker {
  constructor(
    readonly dir: string,
    readonly harness_id: string,
  ) {}

  private get file() {
    return join(this.dir, `${this.harness_id}.json`);
  }

  read(): State {
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8"));
      return { harness_id: this.harness_id, notes: [], outbox: [], next: 1, ...s };
    } catch {
      return { harness_id: this.harness_id, notes: [], outbox: [], next: 1 };
    }
  }

  private write(s: State) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // written whole and then renamed, so a reader never sees half a file
    writeFileSync(`${this.file}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  private change<T>(fn: (s: State) => T): T {
    const s = this.read();
    const out = fn(s);
    this.write(s);
    return out;
  }

  /** Replace the copy of the platform's lists. Notes and the outbox are untouched. */
  setMirror(m: Mirror) {
    this.change((s) => void (s.mirror = m));
  }

  addNote(text: string, now = new Date()): Note {
    return this.change((s) => {
      const note: Note = { id: `N${s.next++}`, text, created_at: now.toISOString() };
      s.notes.push(note);
      return note;
    });
  }

  /** Mark a note done. Returns it, or undefined if there is no open note with that id. */
  finishNote(id: string, now = new Date()): Note | undefined {
    return this.change((s) => {
      const note = s.notes.find((n) => n.id === id && !n.done_at);
      if (note) note.done_at = now.toISOString();
      return note;
    });
  }

  removeNote(id: string): boolean {
    return this.change((s) => {
      const before = s.notes.length;
      s.notes = s.notes.filter((n) => n.id !== id);
      return s.notes.length < before;
    });
  }

  /** Keep a TODO to raise once the API plane can be reached. */
  queue(args: Record<string, unknown>, now = new Date()): Queued {
    return this.change((s) => {
      const q: Queued = { id: `Q${s.next++}`, queued_at: now.toISOString(), args };
      s.outbox.push(q);
      return q;
    });
  }

  /** Drop a queued TODO, sent or not. */
  unqueue(id: string): boolean {
    return this.change((s) => {
      const before = s.outbox.length;
      s.outbox = s.outbox.filter((q) => q.id !== id);
      return s.outbox.length < before;
    });
  }

  /**
   * Send what is waiting, oldest first. `send` raises one TODO and returns its id;
   * it throws `refusal` errors when the API plane answered no, and anything else
   * when it could not be reached. Sending stops at the first one that could not be
   * reached, so the order TODOs were queued in is the order they are raised in.
   * Each one is taken off the list as soon as it is accepted, so a crash part-way
   * never sends an accepted TODO twice.
   */
  async drain(send: (args: Record<string, unknown>) => Promise<string>, isRefusal: (e: unknown) => boolean): Promise<Drained> {
    const out: Drained = { sent: [], refused: [], waiting: 0 };
    for (const q of this.read().outbox.filter((q) => !q.refused)) {
      try {
        const todo = await send(q.args);
        this.unqueue(q.id);
        out.sent.push({ queued: q.id, todo });
      } catch (e) {
        if (!isRefusal(e)) break;
        const reason = (e as Error).message;
        this.change((s) => {
          const kept = s.outbox.find((x) => x.id === q.id);
          if (kept) kept.refused = reason;
        });
        out.refused.push({ ...q, refused: reason });
      }
    }
    out.waiting = this.read().outbox.filter((q) => !q.refused).length;
    return out;
  }
}

/** Which harness this device last acted as, so its tracker can be found when the platform cannot say. */
export function setActive(dir: string, harness_id: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "active"), harness_id, { mode: 0o600 });
}

export function getActive(dir: string): string | undefined {
  try {
    return readFileSync(join(dir, "active"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Forget everything kept on this device. */
export function clear(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}
