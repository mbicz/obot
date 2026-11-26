import type { Envelope, Source } from "../../contract/index.ts";
import { parsePollJson } from "./poll.ts";

/** Normalize a native GitHub, Slack or Linear webhook into the shared envelope. */
export function normalizeSourceEvent(source: Source, body: Record<string, unknown>): Partial<Envelope> | undefined {
  if (source.kind === "github") {
    const repo = (body.repository as { full_name?: string } | undefined)?.full_name ?? "github";
    const pr = body.pull_request as { number?: number; title?: string; html_url?: string } | undefined;
    if (pr) {
      return {
        kind: "pull_request",
        where: repo,
        text: `PR #${pr.number ?? "?"} ${String(body.action ?? "updated")}: ${pr.title ?? "untitled"}`,
        url: pr.html_url,
      };
    }
    const issue = body.issue as { number?: number; title?: string; html_url?: string } | undefined;
    if (issue) {
      return {
        kind: "issue",
        where: repo,
        text: `Issue #${issue.number ?? "?"} ${String(body.action ?? "updated")}: ${issue.title ?? "untitled"}`,
        url: issue.html_url,
      };
    }
    const check = body.check_run as { name?: string; conclusion?: string; html_url?: string } | undefined;
    if (check) {
      return {
        kind: "ci",
        where: repo,
        text: `Check ${check.name ?? "build"} ${check.conclusion ?? "updated"}`,
        url: check.html_url,
      };
    }
  }
  if (source.kind === "slack-socket" && body.type === "event_callback") {
    const event = body.event as { type?: string; text?: string; user?: string; channel?: string } | undefined;
    if (event?.type === "message" && event.text) {
      return {
        kind: "message",
        where: event.channel ?? "slack",
        text: event.text,
        actor: { id: event.user ?? "slack", isBot: false, isSelf: false },
      };
    }
  }
  if (source.kind === "gmail" || source.kind === "email-imap") {
    const [message] = parsePollJson(JSON.stringify([body]));
    if (!message) return undefined;
    return {
      kind: "message",
      where: `email:${String(source.config.mailbox ?? "inbox")}`,
      text: `${message.subject}\n\n${message.text}`,
      url: message.url,
      actor: { id: message.from ?? "email", isBot: false, isSelf: false },
      threads: [`email:${message.thread ?? message.id}`] as Envelope["threads"],
    };
  }
  if (source.kind === "linear") {
    const data = body.data as { identifier?: string; title?: string; url?: string } | undefined;
    if (data?.title) {
      return {
        kind: "issue",
        where: data.identifier ?? "linear",
        text: `${data.identifier ?? "Issue"}: ${data.title}`,
        url: data.url,
      };
    }
  }
  return undefined;
}

