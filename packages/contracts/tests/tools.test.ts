import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  batchResponseSchema,
  batchStepSchema,
  CHANGE_OPS,
  ChangeOp,
  organizeStepBodySchemas,
  organizeStepResponseSchemas,
  organizeToolInputSchemas,
  PANEL_TOOL_INPUT_SCHEMAS,
  PANEL_TOOLS,
  proposeToolResponseSchema,
  STEP_NAMES,
  STEP_TOOLS,
  stepInputSchemas,
  undoResponseSchema,
} from "../src/index.js";

/** Written out on purpose: the table of the code is checked against the spec (sections 5.2 and 7), not against itself. */
const SPEC_STEPS: Record<string, readonly [rpc: string, mcp: string, route: string]> = {
  group_create: ["panelGroupCreate", "wa_panel_group_create", "/api/organize/group-create"],
  group_edit: ["panelGroupEdit", "wa_panel_group_edit", "/api/organize/group-edit"],
  group_archive: ["panelGroupArchive", "wa_panel_group_archive", "/api/organize/group-archive"],
  subject_create: ["panelSubjectCreate", "wa_panel_subject_create", "/api/organize/subject-create"],
  subject_rename: ["panelSubjectRename", "wa_panel_subject_rename", "/api/organize/subject-rename"],
  subject_edit: ["panelSubjectEdit", "wa_panel_subject_edit", "/api/organize/subject-edit"],
  subject_move: ["panelSubjectMove", "wa_panel_subject_move", "/api/organize/subject-move"],
  subject_state: ["panelSubjectState", "wa_panel_subject_state", "/api/organize/subject-state"],
  events_move: ["panelEventsMove", "wa_panel_events_move", "/api/organize/events-move"],
  pending_rename: ["panelPendingRename", "wa_panel_pending_rename", "/api/organize/pending-rename"],
  session_link: ["panelSessionLink", "wa_panel_session_link", "/api/organize/session-link"],
  session_unlink: ["panelSessionUnlink", "wa_panel_session_unlink", "/api/organize/session-unlink"],
  subject_redirect: ["panelSubjectRedirect", "wa_panel_subject_redirect", "/api/organize/subject-redirect"],
};

const SPEC_NEW_READS = [
  "wa_panel_subject_get",
  "wa_panel_groups",
  "wa_panel_compare",
  "wa_panel_find_similar",
  "wa_panel_changes",
];
const SPEC_CONTROLS = ["wa_panel_batch", "wa_panel_undo", "wa_panel_propose", "wa_panel_notify"];
const SPEC_EXISTING = [
  "wa_panel_subjects",
  "wa_panel_events",
  "wa_panel_post",
  "wa_panel_resolve",
  "wa_panel_view_publish",
  "wa_panel_view_update",
];

const pascal = (snake: string) =>
  snake
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");

describe("the table of panel tools", () => {
  it("Given the table, When counted, Then it has the 28 tools: 6 existing, 5 reads, 13 writes, 4 controls", () => {
    expect(PANEL_TOOLS).toHaveLength(28);
    expect(
      PANEL_TOOLS.filter((t) => t.legacy)
        .map((t) => t.mcp)
        .sort(),
    ).toEqual([...SPEC_EXISTING].sort());
    expect(
      PANEL_TOOLS.filter((t) => !t.legacy && t.kind === "read")
        .map((t) => t.mcp)
        .sort(),
    ).toEqual([...SPEC_NEW_READS].sort());
    expect(PANEL_TOOLS.filter((t) => !t.legacy && t.kind === "write")).toHaveLength(13);
    expect(
      PANEL_TOOLS.filter((t) => t.kind === "control")
        .map((t) => t.mcp)
        .sort(),
    ).toEqual([...SPEC_CONTROLS].sort());
    expect(PANEL_TOOLS.filter((t) => !t.legacy)).toHaveLength(22);
  });

  it("Given the table, When names are collected, Then no MCP name, RPC name or route is repeated", () => {
    for (const pick of [
      (t: (typeof PANEL_TOOLS)[number]) => t.mcp,
      (t: (typeof PANEL_TOOLS)[number]) => t.rpc,
      (t: (typeof PANEL_TOOLS)[number]) => `${t.route.method} ${t.route.path}`,
    ]) {
      const values = PANEL_TOOLS.map(pick);
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it("Given each tool, When its names are compared, Then MCP is wa_panel_<snake> and RPC is panel<Pascal> of the same words", () => {
    for (const tool of PANEL_TOOLS) {
      expect(tool.mcp).toMatch(/^wa_panel_[a-z_]+$/);
      expect(tool.rpc).toBe(`panel${pascal(tool.mcp.slice("wa_panel_".length))}`);
    }
  });

  it("Given the 13 steps, When the table maps them, Then each has the RPC, MCP and route the spec lists", () => {
    expect([...STEP_NAMES].sort()).toEqual(Object.keys(SPEC_STEPS).sort());
    for (const step of STEP_NAMES) {
      const [rpc, mcp, route] = SPEC_STEPS[step] ?? [];
      expect(STEP_TOOLS[step]).toEqual({ rpc, mcp, route });
      const entry = PANEL_TOOLS.filter((t) => t.step === step);
      expect(entry).toHaveLength(1);
      expect(entry[0]?.route).toEqual({ method: "POST", path: route });
      expect(entry[0]?.kind).toBe("write");
    }
    expect(Object.keys(STEP_TOOLS)).toHaveLength(13);
  });

  it("Given a tool that is not a step, When read, Then its step is null and only the 13 writes carry one", () => {
    expect(PANEL_TOOLS.filter((t) => t.step !== null)).toHaveLength(13);
    for (const tool of PANEL_TOOLS.filter((t) => t.step === null && t.kind === "write"))
      expect(tool.legacy).toBe(true);
  });

  it("Given the routes of the control tools, When read, Then they are the ones of spec section 7", () => {
    const route = (mcp: string) => PANEL_TOOLS.find((t) => t.mcp === mcp)?.route;
    expect(route("wa_panel_notify")).toEqual({ method: "POST", path: "/api/agent/notifications" });
    expect(route("wa_panel_batch")).toEqual({ method: "POST", path: "/api/organize/batch" });
    expect(route("wa_panel_undo")).toEqual({ method: "POST", path: "/api/organize/undo" });
    expect(route("wa_panel_propose")).toEqual({ method: "POST", path: "/api/proposals" });
    expect(route("wa_panel_groups")).toEqual({ method: "GET", path: "/api/groups" });
    expect(route("wa_panel_compare")).toEqual({ method: "GET", path: "/api/compare" });
    expect(route("wa_panel_find_similar")).toEqual({ method: "GET", path: "/api/similar" });
    expect(route("wa_panel_changes")).toEqual({ method: "GET", path: "/api/changes" });
    expect(route("wa_panel_subject_get")).toEqual({ method: "GET", path: "/api/subjects/:id/detail" });
  });

  it("Given every step, When its schemas are looked up, Then input, body, batch step and answer all exist for it", () => {
    for (const step of STEP_NAMES) {
      expect(organizeToolInputSchemas[step]).toBeDefined();
      expect(organizeStepBodySchemas[step]).toBeDefined();
      expect(stepInputSchemas[step]).toBeDefined();
      expect(organizeStepResponseSchemas[step]).toBeDefined();
    }
    expect(Object.keys(organizeToolInputSchemas).sort()).toEqual([...STEP_NAMES].sort());
    expect(Object.keys(organizeStepResponseSchemas).sort()).toEqual([...STEP_NAMES].sort());
  });

  it("Given the batch step schema, When its tool literals are read, Then they are exactly the step names", () => {
    const literals = batchStepSchema.options.map((option) => option.shape.tool.value).sort();
    expect(literals).toEqual([...STEP_NAMES].sort());
  });

  it("Given every new or extended tool, When the input table is read, Then it has a schema and nothing else", () => {
    const expected = PANEL_TOOLS.filter(
      (t) => !t.legacy || t.mcp === "wa_panel_subjects" || t.mcp === "wa_panel_events",
    ).map((t) => t.mcp);
    expect(Object.keys(PANEL_TOOL_INPUT_SCHEMAS).sort()).toEqual([...expected].sort());
  });

  it("Given the 13 steps, When compared with the change operations, Then each step is an operation and four operations are not steps", () => {
    for (const step of STEP_NAMES) expect(CHANGE_OPS).toContain(step);
    expect(CHANGE_OPS).toHaveLength(17);
    const nonSteps = CHANGE_OPS.filter((op) => !(STEP_NAMES as readonly string[]).includes(op));
    expect([...nonSteps].sort()).toEqual(
      [ChangeOp.PendingResolve, ChangeOp.PendingReopen, ChangeOp.Repoint, ChangeOp.Undo].sort(),
    );
  });
});

describe("a write answer carries no stored text (S-16)", () => {
  const IDLIKE = /(^id$|Id$|Ids$|^repointed$|Version$)/;

  /** Names of the string properties that are neither an enumeration nor an identifier. */
  function freeTextFields(node: unknown, name: string, found: string[] = []): string[] {
    if (typeof node !== "object" || node === null) return found;
    const schema = node as Record<string, unknown>;
    if (
      schema.type === "string" &&
      schema.enum === undefined &&
      schema.const === undefined &&
      !IDLIKE.test(name)
    ) {
      found.push(name);
    }
    if (schema.items !== undefined) freeTextFields(schema.items, name, found);
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      if (Array.isArray(schema[key])) for (const member of schema[key]) freeTextFields(member, name, found);
    }
    if (typeof schema.properties === "object" && schema.properties !== null) {
      for (const [prop, value] of Object.entries(schema.properties)) freeTextFields(value, prop, found);
    }
    if (typeof schema.additionalProperties === "object")
      freeTextFields(schema.additionalProperties, name, found);
    return found;
  }

  const answers: ReadonlyArray<readonly [string, z.ZodType]> = [
    ...Object.entries(organizeStepResponseSchemas),
    ["batchResponseSchema", batchResponseSchema],
    ["undoResponseSchema", undoResponseSchema],
    ["proposeToolResponseSchema", proposeToolResponseSchema],
  ];

  it.each(answers)(
    "Given the %s answer, When its JSON Schema is walked, Then no property can hold free text",
    (_n, schema) => {
      expect(
        freeTextFields(z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }), "root"),
      ).toEqual([]);
    },
  );

  it("Given a schema with a title field, When walked, Then the check finds it (the check can fail)", () => {
    const leaky = z.object({ changeId: z.string(), target: z.object({ id: z.string(), title: z.string() }) });
    expect(freeTextFields(z.toJSONSchema(leaky), "root")).toEqual(["title"]);
  });

  it("Given a write answer with an extra title, When parsed, Then the title is dropped, not passed on", () => {
    const parsed = organizeStepResponseSchemas.subject_rename.parse({
      changeId: "c",
      target: { kind: "subject", id: "s", version: 2 },
      title: "secret",
    });
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });
});
