import type { ChangeView, GroupView, Subject, UndoPreview } from "../api/types.js";
import { json, makeChange, type RouteHandler } from "./fakes.js";
import { baseRoutes } from "./routes.js";

interface Init {
  subjects: Subject[];
  groups?: GroupView[];
}

interface BatchStep {
  tool: string;
  input: Record<string, unknown>;
  as?: string;
}

/**
 * A small stand-in for the panel server that keeps folders and subjects in memory, so a write on screen is followed by
 * the list the real server would give. History and undo answers are set by the test.
 */
export function organizationServer({ subjects, groups = [] }: Init) {
  const state = {
    subjects: [...subjects],
    groups: [...groups],
    changes: [] as ChangeView[],
    undoPreviews: {} as Record<string, UndoPreview>,
  };

  const routes: Record<string, RouteHandler> = {
    ...baseRoutes(),
    "GET /api/groups": ({ url }) =>
      json({
        groups: state.groups.filter((group) => group.state === (url.searchParams.get("state") ?? "active")),
      }),
    "GET /api/subjects": ({ url }) =>
      json({ subjects: state.subjects.filter((s) => s.state === (url.searchParams.get("state") ?? "open")) }),
    "GET /api/subjects/:id": ({ params }) => {
      const found = state.subjects.find((subject) => subject.id === params.id);
      return found
        ? json({ subject: found })
        : json({ error: { code: "not_found", message: "missing" } }, 404);
    },
    "PATCH /api/subjects/:id": ({ params, body }) => {
      const patch = body as Partial<Subject> & { expectedVersion?: number };
      state.subjects = state.subjects.map((subject) =>
        subject.id === params.id
          ? { ...subject, ...stripControl(patch), version: subject.version + 1 }
          : subject,
      );
      const subject = state.subjects.find((candidate) => candidate.id === params.id);
      return json({ subject, changes: [] });
    },
    "PATCH /api/groups/:id": ({ params, body }) => {
      const patch = body as { field: keyof GroupView; value: never };
      state.groups = state.groups.map((group) =>
        group.id === params.id ? { ...group, [patch.field]: patch.value, version: group.version + 1 } : group,
      );
      const group = state.groups.find((candidate) => candidate.id === params.id);
      return json({
        group,
        change: makeChange({
          id: "c-group",
          op: "group_edit",
          target: { kind: "group", id: params.id ?? "" },
        }),
      });
    },
    "POST /api/groups": ({ body }) => {
      const input = body as { title: string };
      const group = createGroup(input.title);
      return json({
        group,
        change: makeChange({ id: "c-new", op: "group_create", target: { kind: "group", id: group.id } }),
      });
    },
    "POST /api/organize/batch": ({ body }) => {
      const refs = new Map<string, string>();
      for (const step of (body as { steps: BatchStep[] }).steps) applyStep(step, refs);
      return json({
        dryRun: false,
        ok: true,
        batchId: "b-new",
        steps: [],
        totals: { subjects: [], groups: [] },
      });
    },
    "GET /api/changes": ({ url }) => {
      const changeId = url.searchParams.get("changeId");
      return json({
        changes: changeId ? state.changes.filter((change) => change.id === changeId) : state.changes,
      });
    },
    "GET /api/changes/:id/undo-preview": ({ params }) =>
      json(state.undoPreviews[`change:${params.id}`] ?? { ok: true, blockedBy: [] }),
    "POST /api/organize/undo": ({ body }) => {
      const target = body as { changeId?: string; batchId?: string; dryRun?: boolean };
      if (target.dryRun) {
        return json(state.undoPreviews[`batch:${target.batchId}`] ?? { ok: true, blockedBy: [] });
      }
      return json({ undoChangeIds: ["u1"], revertedChangeIds: [target.changeId ?? target.batchId] });
    },
  };

  let created = 0;
  function createGroup(title: string): GroupView {
    created += 1;
    const group: GroupView = {
      id: `g-new-${created}`,
      title,
      description: null,
      color: "slate",
      order: 1000 + created,
      state: "active",
      locked: false,
      createdBy: "owner",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      version: 1,
      subjectCount: 0,
    };
    state.groups = [...state.groups, group];
    return group;
  }

  function resolve(value: unknown, refs: Map<string, string>): unknown {
    if (value !== null && typeof value === "object" && "ref" in value) {
      return refs.get(String((value as { ref: unknown }).ref));
    }
    return value;
  }

  function applyStep(step: BatchStep, refs: Map<string, string>) {
    if (step.tool === "group_create") {
      const group = createGroup(String(step.input.title));
      if (step.as) refs.set(step.as, group.id);
    } else if (step.tool === "subject_move") {
      const groupId = resolve(step.input.groupId, refs) as string | null;
      state.subjects = state.subjects.map((subject) =>
        subject.id === step.input.subjectId ? { ...subject, groupId, version: subject.version + 1 } : subject,
      );
    } else if (step.tool === "group_archive") {
      state.groups = state.groups.map((group) =>
        group.id === step.input.groupId ? { ...group, state: "archived" } : group,
      );
    }
  }

  return { state, routes };
}

function stripControl(patch: Record<string, unknown>) {
  const { expectedVersion: _expected, reason: _reason, ...fields } = patch;
  return fields;
}
