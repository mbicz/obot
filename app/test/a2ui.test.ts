import { describe, expect, test } from "bun:test";
import {
  BASIC_CATALOG,
  applyEnvelopes,
  atPath,
  resolve,
  splitA2ui,
  surfaceToMessages,
  surfacesFrom,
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

  test("a rendered surface serializes back to A2UI messages", () => {
    const surfaces = applyEnvelopes({}, [{
      version: "1.0",
      createSurface: {
        surfaceId: "profile",
        components: [{ id: "root", component: "Text", text: "About Coder" }],
        dataModel: { name: "Coder" },
      },
    }]);
    const messages = surfaceToMessages(surfaces.profile!);
    expect(messages).toHaveLength(1);
    const roundTrip = applyEnvelopes({}, messages);
    expect(roundTrip.profile?.components.root?.text).toBe("About Coder");
    expect(atPath(roundTrip.profile?.dataModel, "/name")).toBe("Coder");
  });

  test("a malformed block is dropped without losing the prose", () => {
    const { text, surfaces } = surfacesFrom("Still here.\n```a2ui\nnot json\n```");
    expect(text).toBe("Still here.");
    expect(surfaces).toEqual([]);
  });
});
