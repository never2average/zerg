// The documented local setup and the end-to-end script, checked as an operator meets them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "@zerg/db";
import { handle } from "../src/server";

const root = join(import.meta.dir, "../../..");
const tmp = mkdtempSync(join(tmpdir(), "zerg-ops-"));
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch: handle });
});
afterAll(async () => {
  await server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

test("OPS-readme-local-flow: .env.example, copied as it is, starts the API plane against the compose services", async () => {
  const example: Record<string, string> = {};
  for (const line of readFileSync(join(root, ".env.example"), "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) example[m[1]!] = m[2]!;
  }
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  const inCompose = (name: string) => new RegExp(`${name}: (\\S+)`).exec(compose)![1]!;
  // the services "bun run services" starts, on the ports the compose file gives them on this machine
  expect(example.DATABASE_URL).toBe(`postgres://${inCompose("POSTGRES_USER")}:${inCompose("POSTGRES_PASSWORD")}@localhost:55432/${inCompose("POSTGRES_DB")}`);
  expect(compose).toContain('"127.0.0.1:55432:5432"');
  expect(example.S3_ENDPOINT).toBe("http://localhost:59000");
  expect(compose).toContain('"127.0.0.1:59000:9000"');
  expect(example.S3_ACCESS_KEY_ID).toBe(inCompose("MINIO_ROOT_USER"));
  expect(example.S3_SECRET_ACCESS_KEY).toBe(inCompose("MINIO_ROOT_PASSWORD"));
  expect(example.ZERG_OBJECT_STORE_URL).toBe(inCompose("ZERG_OBJECT_STORE_URL"));

  // with exactly those settings and nothing from this shell, the API plane has all it asks for
  const p = Bun.spawn(["bun", join(root, "apps/api/src/server.ts")], {
    cwd: tmp, // no .env here: only what the example gives
    env: { PATH: process.env.PATH!, ...example, PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = p.stdout.getReader();
  let out = "";
  const deadline = Date.now() + 10_000;
  while (!out.includes("listening") && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  p.kill("SIGTERM");
  const err = await new Response(p.stderr).text();
  await p.exited;
  expect(err).not.toContain("cannot start");
  expect(out).toContain("zerg API plane listening");
}, 30_000);

test("OPS-e2e-leftover-schedule: the end-to-end script removes its every-minute schedule when it fails part-way", async () => {
  // no compute area here, so the script gets as far as waiting for a run and gives up
  const p = Bun.spawn(["bun", join(root, "scripts/e2e.ts"), "--api", server.url.toString().replace(/\/$/, ""), "--db", process.env.DATABASE_URL!, "--run-wait-ms", "1000"], {
    cwd: tmp,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const [ws] = await sql`select id from workspaces where name like 'E2E Co %' order by split_part(id, '-', 2)::bigint desc limit 1`;
  if (!ws) console.error(out.slice(-2000), err);
  expect(ws).toBeDefined();
  const schedules = await sql`select id, enabled, deleted_at from schedules where workspace_id = ${ws!.id}`;
  // the runs it queued stay queued for nobody: close them, so no other test file's compute loop picks them up
  await sql`update runs set status = 'failed', finished_at = now(), output = 'closed by the test' where workspace_id = ${ws!.id} and status = 'queued'`;
  if (code !== 1 || !/FAIL after \d+ checks/.test(err)) console.error(out.slice(-2000), err);
  expect(code).toBe(1);
  expect(err).toMatch(/FAIL after \d+ checks/);
  expect(out).toMatch(/schedule SCH-\d+/); // far enough to have made the schedule
  expect(schedules.length).toBe(1);
  expect(schedules[0]).toMatchObject({ enabled: false });
  expect(schedules[0]!.deleted_at).not.toBeNull();
}, 120_000);
