// The MCP surface: what a harness can do through the API plane.
import { z } from "zod";
import { switchHarness } from "@zerg/identity";
import type { Actor, Sql } from "./common";
import * as artifacts from "./artifacts";
import * as budgets from "./budgets";
import * as org from "./company";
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
      "resource_consumption_approval {resource, amount? {quantity, unit}, access?, purpose, window?}; resource_budget_crud {op: create|update|delete, target?, budget?, reason?}.",
    input: todos.raiseInput,
    run: (sql, actor, a) => todos.raiseTodo(sql, actor, a),
  },
  {
    name: "todo_resolve",
    description:
      "Decide a TODO addressed to your function. An approved consumption request returns a signed grant; an approved budget change is applied at once.",
    input: todos.resolveInput,
    run: (sql, actor, a) => todos.resolveTodo(sql, actor, a),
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
    input: org.sessionInput,
    run: (sql, actor, a) => org.startSession(sql, actor, a),
  },
  {
    name: "session_end",
    description: "Mark a session of your active harness as ended.",
    input: z.object({ id: z.string() }),
    run: (sql, actor, a) => org.endSession(sql, actor, a.id),
  },
];
