import { expect, test } from "bun:test";
import { compileRules, FastPath, Subscriptions, type Rule } from "../src/pipeline";
import { fromSlack, type SlackSocketFrame } from "../src/slack";

const SELF = "U_OBOT";
const PR = "https://github.com/mbicz/obot/pull/42";

// Per-workspace rules as a user would write them in the project workspace config.
const rules: Rule[] = [
  { id: "self-noise", when: 'e.where == "C_RANDOM"', mode: "ignore" },
  { id: "eng-mentions", when: 'e.where == "C_ENG" && e.kind == "app_mention"', mode: "explicit" },
  {
    id: "eng-plan-watch",
    when: 'e.where == "C_ENG" && (e.text.lowerAscii().matches("\\\\b(plan|scope|milestone)\\\\b") || e.threads.exists(t, t.startsWith("github:")))',
    mode: "candidate",
  },
];

function frame(id: string, event: Partial<SlackSocketFrame["payload"]["event"]>): SlackSocketFrame {
  return {
    envelope_id: `env-${id}`,
    type: "events_api",
    payload: {
      team_id: "T1",
      event_id: id,
      event: { type: "message", channel: "C_ENG", ts: "1731800000.000100", user: "U_ALICE", ...event },
    },
  };
}

function setup() {
  const subs = new Subscriptions();
  // The PR worker session subscribed to its PR thread when it was spawned.
  subs.subscribe("github:mbicz/obot:pr:42", "sess-pr42");
  return new FastPath(rules, subs);
}

test("own bot message is dropped before any rule", () => {
  const e = fromSlack(frame("Ev1", { user: SELF, text: "done" }), SELF)!;
  expect(setup().route(e)).toEqual({ kind: "dropped", reason: "self" });
});

test("redelivered Socket Mode frame is idempotent", () => {
  const fp = setup();
  const e = fromSlack(frame("Ev2", { text: "lunch?" }), SELF)!;
  fp.route(e);
  expect(fp.route(e)).toEqual({ kind: "dropped", reason: "duplicate" });
});

test("chatter in an ignored channel costs no model call", () => {
  const e = fromSlack(frame("Ev3", { channel: "C_RANDOM", text: "anyone seen the plan?" }), SELF)!;
  expect(setup().route(e)).toEqual({ kind: "filtered", rule: "self-noise" });
});

test("Slack comment linking a subscribed PR reaches that PR's worker without the router", () => {
  const e = fromSlack(
    frame("Ev4", { text: `I think ${PR} should not touch the auth module`, thread_ts: "1731799999.000001" }),
    SELF,
  )!;
  expect(e.threads).toEqual(["slack:T1:C_ENG:1731799999.000001", "github:mbicz/obot:pr:42"]);
  expect(setup().route(e)).toEqual({
    kind: "delivered",
    sessions: ["sess-pr42"],
    via: ["github:mbicz/obot:pr:42"],
  });
});

test("unsubscribed @mention goes to the router as explicit", () => {
  const e = fromSlack(
    frame("Ev5", { type: "app_mention", text: `<@${SELF}> can you review the migration?` }),
    SELF,
  )!;
  expect(setup().route(e)).toEqual({ kind: "decide", strength: "explicit", rule: "eng-mentions" });
});

test("unaddressed plan talk becomes an inferred candidate (proactive path)", () => {
  const e = fromSlack(frame("Ev6", { text: "we should cut the Plan B milestone to two weeks" }), SELF)!;
  expect(setup().route(e)).toEqual({ kind: "decide", strength: "inferred", rule: "eng-plan-watch" });
});

test("bot (CI) post on a subscribed PR is not passed through as a person's message", () => {
  const e = fromSlack(
    frame("Ev7", { user: undefined, bot_id: "B_CI", subtype: "bot_message", text: `CI failed on ${PR}` }),
    SELF,
  )!;
  expect(setup().route(e)).toEqual({ kind: "decide", strength: "inferred", rule: "eng-plan-watch" });
});

test("invalid CEL rule is rejected at config load", () => {
  expect(() => compileRules([{ id: "bad", when: "e.where ==", mode: "candidate" }])).toThrow(/rule bad/);
});

test("RE2-only regex syntax is rejected at config load, not on the first matching event", () => {
  expect(() =>
    compileRules([{ id: "re2", when: 'e.text.matches("(?i)plan")', mode: "candidate" }]),
  ).toThrow(/rule re2: regex .* not portable/);
});
