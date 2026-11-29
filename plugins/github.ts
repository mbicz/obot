import type { ContextItem, SourcePlugin } from "../app/server/plugin.ts";

/**
 * GitHub webhook adapter.
 *
 * It normalizes only the events that can verify a completion contract and, on
 * success, sets `observation` so the core writes a task-scoped observation. A
 * failed CI run is context, not evidence: it carries no observation, so a
 * `ci-green` contract stays unmet.
 */
type Body = Record<string, unknown>;

function record(value: unknown): Body | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Body : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function observation(value: {
  contract: "ci-green" | "pr-approved" | "pr-merged";
  ref?: string;
  text: string;
}): NonNullable<ContextItem["observation"]> {
  return { contract: value.contract, ...(value.ref ? { ref: value.ref } : {}), text: value.text };
}

function item(input: {
  id: string;
  body: Body;
  kind: string;
  where: string;
  text: string;
  url?: string;
  observation?: NonNullable<ContextItem["observation"]>;
}): ContextItem {
  const sender = record(input.body.sender);
  return {
    id: input.id,
    text: input.text,
    kind: input.kind,
    where: input.where,
    actor: text(sender?.login) ?? "github",
    isBot: true,
    ...(input.url ? { url: input.url } : {}),
    ...(input.observation ? { observation: input.observation } : {}),
  };
}

const plugin: SourcePlugin = {
  id: "github",
  name: "GitHub",
  description: "Verify ci-green, pr-approved and pr-merged tasks from GitHub webhooks.",
  mode: "push",
  config: [
    { key: "secret", label: "Webhook secret", placeholder: "optional", secret: true },
  ],
  ingest: ({ body }): ContextItem[] => {
    const repo = text(record(body.repository)?.full_name) ?? "unknown";

    const run = record(body.check_run);
    if (run) {
      const branch = text(record(run.check_suite)?.head_branch) ?? text(run.head_branch);
      const conclusion = text(run.conclusion);
      const name = text(run.name) ?? "checks";
      const sha = text(run.head_sha);
      const passed = conclusion === "success";
      return [item({
        id: `gh:check:${number(run.id) ?? sha ?? branch ?? name}:${conclusion ?? "pending"}`,
        body,
        kind: "ci",
        where: repo,
        text: passed
          ? `ci-green passed: ${name} on ${branch ?? sha ?? "the branch"}`
          : `CI ${conclusion ?? "pending"}: ${name} on ${branch ?? sha ?? "the branch"}`,
        ...(text(run.html_url) ? { url: text(run.html_url)! } : {}),
        ...(passed ? {
          observation: observation({
            contract: "ci-green",
            ...(branch ? { ref: branch } : {}),
            text: `ci-green passed: ${name} on ${branch ?? sha ?? "the branch"}`,
          }),
        } : {}),
      })];
    }

    const review = record(body.review);
    const pr = record(body.pull_request);
    if (review && pr && text(body.action) === "submitted" && text(review.state) === "approved") {
      const branch = text(record(pr.head)?.ref);
      const prNumber = String(number(pr.number) ?? "");
      return [item({
        id: `gh:review:${number(review.id) ?? prNumber}:approved`,
        body,
        kind: "pull_request_review",
        where: repo,
        text: `pr-approved: #${prNumber || "?"} was approved`,
        ...(text(review.html_url) ? { url: text(review.html_url)! } : {}),
        observation: observation({
          contract: "pr-approved",
          ...(branch ? { ref: branch } : {}),
          text: `pr-approved: #${prNumber || "?"} was approved`,
        }),
      })];
    }

    if (pr) {
      const branch = text(record(pr.head)?.ref);
      const prNumber = String(number(pr.number) ?? "");
      const merged = Boolean(pr.merged) || (text(body.action) === "closed" && pr.merged === true);
      return [item({
        id: `gh:pr:${prNumber || branch || "unknown"}:${text(body.action) ?? "event"}`,
        body,
        kind: "pull_request",
        where: repo,
        text: merged
          ? `pr-merged: #${prNumber || "?"} into ${text(record(pr.base)?.ref) ?? "the base"}`
          : `PR #${prNumber || "?"}: ${text(body.action) ?? "updated"}`,
        ...(text(pr.html_url) ? { url: text(pr.html_url)! } : {}),
        ...(merged ? {
          observation: observation({
            contract: "pr-merged",
            ...(branch ? { ref: branch } : {}),
            text: `pr-merged: #${prNumber || "?"}`,
          }),
        } : {}),
      })];
    }

    return [];
  },
  sample: () => ({
    check_run: { id: 1, name: "test", conclusion: "success", head_sha: "abc", check_suite: { head_branch: "main" } },
    repository: { full_name: "acme/obot" },
    sender: { login: "ci" },
  }),
};

export default plugin;
