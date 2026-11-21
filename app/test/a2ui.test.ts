import { describe, expect, test } from "bun:test";
import {
  BASIC_CATALOG,
  applyEnvelopes,
  atPath,
  resolve,
  splitA2ui,
  surfacesFrom,
  workspaceSurface,
  type A2uiEnvelope,
} from "../studio/src/a2ui.ts";

describe("A2UI 1.0 surfaces", () => {
  test("a fenced block is stripped from prose and becomes a surface", () => {
    const message = [
      "Here is the board.",
      "```a2ui",
      JSON.stringify([{
        version: "1.0",
        createSurface: {
          surfaceId: "board",
          catalogId: BASIC_CATALOG,
          components: [
            { id: "root", component: "Column", children: ["title"] },
            { id: "title", component: "Text", text: "Tasks" },
          ],
          dataModel: { title: "Tasks" },
        },
      }]),
      "```",
    ].join("\n");

    const { text, envelopes } = splitA2ui(message);
    expect(text).toBe("Here is the board.");
    expect(envelopes).toHaveLength(1);

    const surfaces = applyEnvelopes({}, envelopes);
    expect(surfaces.board?.catalogId).toBe(BASIC_CATALOG);
    expect(surfaces.board?.components.root?.component).toBe("Column");
    expect(surfaces.board?.components.title?.text).toBe("Tasks");
  });

  test("updateComponents and updateDataModel mutate an existing surface", () => {
    const envelopes: A2uiEnvelope[] = [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "live",
          components: [{ id: "root", component: "Text", text: { "@path": "/status" } }],
          dataModel: { status: "idle" },
        },
      },
      {
        version: "1.0",
        updateDataModel: { surfaceId: "live", path: "/status", value: "running" },
      },
      {
        version: "1.0",
        updateComponents: { surfaceId: "live", components: [{ id: "extra", component: "Text", text: "note" }] },
      },
    ];
    const surfaces = applyEnvelopes({}, envelopes);
    expect(atPath(surfaces.live?.dataModel, "/status")).toBe("running");
    expect(surfaces.live?.components.extra?.component).toBe("Text");
  });

  test("dynamic bindings resolve paths, templates and formatString", () => {
    const model = { agent: { name: "Coder", skills: 2 }, items: [{ name: "one" }, { name: "two" }] };
    expect(resolve({ "@path": "/agent/name" }, model)).toBe("Coder");
    expect(resolve({ "@call": "formatString", args: { value: "${/agent/name} has ${/agent/skills} skills" } }, model))
      .toBe("Coder has 2 skills");
    expect(resolve({ "@path": "name" }, model, model.items[1])).toBe("two");
    expect(resolve({ "@call": "required", args: { value: "" } }, model)).toBe(false);
  });

  test("the workspace surface is a Basic Catalog tree bound to ledger data", () => {
    const [surface] = workspaceSurface({
      workspace: { id: "ws_demo", name: "Demo" },
      coordinator: "agt_coord",
      agents: [
        { id: "agt_coord", name: "Coordinator", handle: "coordinator", state: "active", skills: [], plugins: [], subscriptions: 0 },
        { id: "agt_coder", name: "Coder", handle: "coder", state: "active", parent: "agt_coord", skills: ["skill_review"], plugins: ["github"], subscriptions: 2 },
      ],
      running: 1,
      attention: [{ id: "att_1", question: "Ship it?", kind: "approval", options: ["yes", "no"] }],
    })!;
    expect(surface.catalogId).toBe(BASIC_CATALOG);
    expect(surface.components.root?.component).toBe("Card");
    expect(atPath(surface.dataModel, "/workspace/name")).toBe("Demo");
    expect(atPath(surface.dataModel, "/agents/1/skills")).toBe(1);
    expect(atPath(surface.dataModel, "/stats/needs")).toBe(1);
    expect(surface.components.team?.component).toBe("List");
  });

  test("a malformed block is dropped without losing the prose", () => {
    const { text, surfaces } = surfacesFrom("Still here.\n```a2ui\nnot json\n```");
    expect(text).toBe("Still here.");
    expect(surfaces).toEqual([]);
  });
});
