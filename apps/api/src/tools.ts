// The MCP surface: what a harness can do through the API plane.
import { z } from "zod";
import { switchHarness } from "@zerg/identity";
import type { Actor, Sql } from "./common";
import { adminTools } from "./admin";
import * as artifacts from "./artifacts";
import * as budgets from "./budgets";
import * as graph from "./graph";
import * as initiatives from "./initiatives";
import * as org from "./company";
import * as sessions from "./sessions";
import * as todos from "./todos";

export type Tool = {
  name: string;
  description: string;
  input: z.ZodType;
  readOnly?: boolean;
  run: (sql: Sql, actor: Actor, args: any) => Promise<unknown>;
};

const none = z.object({});

export const tools: Tool[] = [
  {
    name: "whoami",
    description: "The harness you are acting as, its function, and the person and device behind this key.",
    input: none,
    readOnly: true,
    run: async (sql, actor) => {
      const [h] = await sql`select h.name, f.name as function_name from harnesses h join functions f on f.id = h.function_id where h.id = ${actor.harness_id}`;
      return { ...actor, harness_name: h.name, function_name: h.function_name };
    },
  },
  {
    name: "company",
    description:
      "The company graph: every function with its members and what it owns (resources, budgets, context, approval rules). Read this to find which function to ask before raising a TODO.",
    input: z.object({ function: z.string().optional().describe("Only this function.") }),
    readOnly: true,
    run: (sql, actor, a) => org.company(sql, actor, a.function),
  },
  {
    name: "enums",
    description: "The company's registry of allowed values (units, access levels, states, outcomes, periods). Every enum value you send must come from here.",
    input: z.object({ key: z.string().optional() }),
    readOnly: true,
    run: (sql, actor, a) => org.readEnums(sql, actor.workspace_id, a.key),
  },
  {
    name: "harness_library",
    description: "Every harness in the company, which one is active for you, and which you may switch to.",
    input: none,
    readOnly: true,
    run: (sql, actor) => org.harnessLibrary(sql, actor),
  },
  {
    name: "harness_switch",
    description: "Make an existing harness from the library your active one. You pick up its TODO list and sessions; later calls act as that harness.",
    input: z.object({ harness: z.string() }),
    run: async (sql, actor, a) => {
      await switchHarness(sql, actor, a.harness);
      return { active_harness: a.harness };
    },
  },
  {
    name: "inbox",
    description: "Open TODOs other harnesses have addressed to your function, oldest first.",
    input: none,
    readOnly: true,
    run: (sql, actor) => todos.inbox(sql, actor),
  },
  {
    name: "todo_list",
    description: "Your active harness's own TODO list, under its four headings.",
    input: z.object({ open_only: z.boolean().optional() }),
    readOnly: true,
    run: (sql, actor, a) => todos.todoList(sql, actor, a.open_only),
  },
  {
    name: "todo_get",
    description: "One TODO in full: payload, links, resolution and history. Only for TODOs you raised or that are addressed to your function.",
    input: z.object({ id: z.string() }),
    readOnly: true,
    run: (sql, actor, a) => todos.getTodo(sql, actor, a.id),
  },
  {
    name: "todo_raise",
    description:
      "Ask another function for something you do not own. Four types: context_clarification {question, already_known?}; approach_approval {summary, plan?, affected?}; " +
      "resource_consumption_approval {resource, amount? {quantity, unit}, access?, purpose, window?}; resource_budget_crud {op: create|update|delete, target?, budget?, reason?}. " +
      "`about` says what it concerns: [{artifact, section?, version?}] pins it to a version, [{session, entry?}] asks for the answer at a line of one of your sessions. " +
      "`links` ties it to other TODOs as it is raised (depends_on, caused_by, supersedes, part_of, duplicate_of, handover_of, revises); supersedes makes a TODO of yours void.",
    input: todos.raiseInput,
    run: (sql, actor, a) => todos.raiseTodo(sql, actor, a),
  },
  {
    name: "todo_resolve",
    description:
      "Decide a TODO addressed to your function. An approved consumption request returns a signed grant; an approved budget change is applied at once. " +
      "A TODO that points into a session is answered there too, as a line. A positive outcome voids the decisions of your function that this TODO revises. " +
      "`counter` on a consumption request you approve is what you approve: the grant and what may be drawn follow it.",
    input: todos.resolveInput,
    run: (sql, actor, a) => todos.resolveTodo(sql, actor, a),
  },
  {
    name: "grant_check",
    description:
      "For the system that guards a resource: does this grant hold right now? A grant's signature and expiry say what was approved, not whether the approval was since taken back; this does. Honour a grant only while it answers holds: true.",
    input: todos.grantCheckInput,
    readOnly: true,
    run: (sql, actor, a) => todos.checkGrant(sql, actor, a),
  },
  {
    name: "todo_set_state",
    description: "Put an open TODO on hold, reopen it, or (as its requester) withdraw it.",
    input: todos.stateInput,
    run: (sql, actor, a) => todos.setTodoState(sql, actor, a),
  },
  {
    name: "draw",
    description:
      "Record consumption of a resource, either inside a budget you are a member of or under an approved resource_consumption_approval TODO. Refused if it would go over the limit.",
    input: budgets.drawInput,
    run: (sql, actor, a) => budgets.draw(sql, actor, a),
  },
  {
    name: "refund",
    description: "Reverse all or part of an earlier draw. Recorded as a new ledger row; the original is never changed.",
    input: budgets.refundInput,
    run: (sql, actor, a) => budgets.refund(sql, actor, a),
  },
  {
    name: "artifact_list",
    description: "Artifacts in the workspace, newest first.",
    input: z.object({ initiatives_only: z.boolean().optional() }),
    readOnly: true,
    run: (sql, actor, a) => artifacts.listArtifacts(sql, actor, a.initiatives_only),
  },
  {
    name: "artifact_get",
    description: "One artifact with all its sections, relations and status history.",
    input: z.object({ id: z.string() }),
    readOnly: true,
    run: (sql, actor, a) => artifacts.readArtifact(sql, actor.workspace_id, a.id),
  },
  {
    name: "artifact_create",
    description: "Open an artifact (set is_initiative for an initiative). You may open sections for other functions, but only the owning function can write them.",
    input: artifacts.createInput,
    run: (sql, actor, a) => artifacts.createArtifact(sql, actor, a),
  },
  {
    name: "artifact_write_section",
    description: "Write a section your function owns, or add a new section owned by your function. Bumps the section's and the artifact's version.",
    input: artifacts.writeInput,
    run: (sql, actor, a) => artifacts.writeSection(sql, actor, a),
  },
  {
    name: "artifact_set_status",
    description: "Change the status of an artifact your function opened.",
    input: artifacts.statusInput,
    run: (sql, actor, a) => artifacts.setArtifactStatus(sql, actor, a),
  },
  {
    name: "session_start",
    description: "Register a session under your active harness's TODO list, tagged with this device. Returns the object-store address its JSONL transcript belongs at.",
    input: sessions.sessionInput,
    run: (sql, actor, a) => sessions.startSession(sql, actor, a),
  },
  {
    name: "session_end",
    description: "Mark a session of your active harness as ended.",
    input: z.object({ id: z.string() }),
    run: (sql, actor, a) => sessions.endSession(sql, actor, a.id),
  },
  {
    name: "session_append",
    description:
      "Append JSONL lines to a session's transcript in the object store. For sessions of your active harness, or ones shared with you to respond in. " +
      "Each line gets an envelope {id, by, person, device, at, content}; what you put in a line is yours and is stored as given. Returns the line ids used.",
    input: sessions.appendInput,
    run: (sql, actor, a) => sessions.appendSession(sql, actor, a),
  },
  {
    name: "session_read",
    description: "Read a session's lines in order, from line id `from`. For sessions of your active harness, ones shared with you, and ones named by a TODO addressed to your function. `next` is set when there is more.",
    input: sessions.readInput,
    readOnly: true,
    run: (sql, actor, a) => sessions.readSession(sql, actor, a),
  },
  {
    name: "session_list",
    description: "Sessions under your active harness's TODO list (own) and sessions other harnesses have shared with you (shared), newest first.",
    input: z.object({ open_only: z.boolean().optional() }),
    readOnly: true,
    run: (sql, actor, a) => sessions.listSessions(sql, actor, a.open_only),
  },
  {
    name: "session_share",
    description:
      "Share a session of your active harness with an account or a person. can: read lets them read it; respond also lets them append lines under their own account. " +
      "Sharing again changes what they can do or until when. To ask a function for an answer at one line, raise a TODO with about: [{session, entry}] instead.",
    input: sessions.shareInput,
    run: (sql, actor, a) => sessions.shareSession(sql, actor, a),
  },
  {
    name: "session_unshare",
    description: "Stop sharing a session of your active harness with an account or a person.",
    input: sessions.unshareInput,
    run: (sql, actor, a) => sessions.unshareSession(sql, actor, a),
  },
  ...graph.tools,
  ...initiatives.tools,
  ...adminTools,
];
