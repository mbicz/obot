import { afterEach, describe, expect, test } from "bun:test";
import { gmailItem, gmailQuery } from "../clients/gmail.ts";
import gmail from "../../plugins/gmail.ts";
import { parseContextItems } from "../../plugins/command.ts";

/**
 * The Gmail connector is packaged: a plugin declaration, a CLI that speaks the
 * Gmail REST API, and the same generic item parser as every other poll source.
 * The API here is a loopback stub, so the test needs no Google account, no
 * network and no token.
 */

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const MESSAGES = [
  {
    id: "18f1a",
    threadId: "18f1a-thread",
    subject: "Launch checklist",
    from: "Milo <milo@example.com>",
    snippet: "The Friday checklist is ready for review.",
    internalDate: "1764547200000",
    labelIds: ["INBOX", "UNREAD"],
  },
  {
    id: "18f1b",
    threadId: "18f1b-thread",
    subject: "Invoice",
    from: "billing@example.com",
    snippet: "November invoice attached.",
    internalDate: "1764550800000",
    labelIds: ["SENT"],
  },
];

/** A minimal Gmail stub: the list endpoint and one metadata endpoint per id. */
function gmailStub(): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== "Bearer test-token") {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (url.pathname === "/gmail/v1/users/me/messages") {
        const limit = Number(url.searchParams.get("maxResults") ?? 10);
        return Response.json({
          messages: MESSAGES.slice(0, limit).map((message) => ({ id: message.id })),
          resultSizeEstimate: MESSAGES.length,
          query: url.searchParams.get("q"),
        });
      }
      const match = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname);
      const message = match ? MESSAGES.find((entry) => entry.id === match[1]) : undefined;
      if (!message) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({
        id: message.id,
        threadId: message.threadId,
        snippet: message.snippet,
        internalDate: message.internalDate,
        labelIds: message.labelIds,
        payload: {
          headers: [
            { name: "From", value: message.from },
            { name: "Subject", value: message.subject },
          ],
        },
      });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

/**
 * Spawn asynchronously: the Gmail stub runs on this process's event loop, so a
 * synchronous child would block the server that answers it.
 */
async function runCli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, new URL("../clients/gmail.ts", import.meta.url).pathname, ...args],
    { env: { ...process.env, GMAIL_ACCESS_TOKEN: "", ...env }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("gmail connector", () => {
  test("the CLI lists messages as generic context items", async () => {
    const base = gmailStub();
    const result = await runCli(["--token", "test-token", "--base", base, "--limit", "2", "--query", "in:inbox"]);
    expect(result.code).toBe(0);
    const items = parseContextItems(result.stdout);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "18f1a",
      kind: "email",
      where: "inbox",
      actor: "milo@example.com",
      threads: ["18f1a-thread"],
      at: "2025-12-01T00:00:00.000Z",
    });
    expect(items[0]!.text).toContain("Launch checklist");
    expect(items[0]!.text).toContain("Friday checklist");
    // A non-inbox label is still a mailbox item, not dropped.
    expect(items[1]!.where).toBe("mail");
  });

  test("the cursor becomes a Gmail after: clause", async () => {
    const base = gmailStub();
    const after = "2025-12-01T00:00:00.000Z";
    const result = await runCli(["--token", "test-token", "--base", base, "--after", after, "--query", "label:work"]);
    expect(result.code).toBe(0);
    // The stub echoes the query; read it from a fresh request instead.
    expect(gmailQuery("label:work", after)).toBe(`label:work after:${Math.floor(Date.parse(after) / 1000)}`);
    expect(gmailQuery(undefined, undefined)).toBe("in:inbox -in:chats");
    expect(gmailQuery("in:anywhere", "not-a-date")).toBe("in:anywhere");
  });

  test("a missing token fails with an instruction, not an empty list", async () => {
    const result = await runCli(["--base", gmailStub()]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("GMAIL_ACCESS_TOKEN");
  });

  test("a rejected token fails the poll instead of reporting success", async () => {
    const result = await runCli(["--token", "wrong", "--base", gmailStub()]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Gmail list failed: 401");
  });

  test("the plugin declares a poll command and the generic parser", () => {
    expect(gmail.id).toBe("gmail");
    expect(gmail.mode).toBe("poll");
    expect(gmail.command?.at(-1)).toBe("{limit}");
    expect(gmail.command).toContain("{cursor}");
    expect(gmail.config?.map((field) => field.key)).toContain("query");
    expect(gmail.validate?.({ query: 3 })).toEqual(["query must be a string"]);
    const items = MESSAGES.map((message) => gmailItem({
      id: message.id,
      threadId: message.threadId,
      snippet: message.snippet,
      internalDate: message.internalDate,
      labelIds: message.labelIds,
      payload: { headers: [
        { name: "From", value: message.from },
        { name: "Subject", value: message.subject },
      ] },
    }));
    expect(gmail.poll?.({ stdout: JSON.stringify(items), config: {} })).toHaveLength(2);
  });

  test("a message without an id or with no subject is handled", () => {
    expect(gmailItem({ snippet: "anonymous" })).toBeUndefined();
    const item = gmailItem({ id: "x", snippet: "", internalDate: "bad" });
    expect(item?.text).toBe("(no subject)");
    expect(item?.at).toBeUndefined();
    expect(item?.actor).toBeUndefined();
  });
});
