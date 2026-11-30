import type { SourcePlugin } from "../app/server/plugin.ts";
import { parseContextItems } from "./command.ts";

/**
 * Gmail poll connector.
 *
 * The plugin is a thin declaration: the core runs `clients/gmail.ts` with the
 * source's cursor, and the same generic item parser turns its JSON into
 * context. The access token comes from `GMAIL_ACCESS_TOKEN` (scope
 * `gmail.readonly`), never from the source config, so it is not stored in the
 * ledger.
 */
const connector = new URL("../app/clients/gmail.ts", import.meta.url).pathname;

const plugin: SourcePlugin = {
  id: "gmail",
  name: "Gmail",
  description: "Poll a mailbox over the Gmail API with an access token from GMAIL_ACCESS_TOKEN.",
  mode: "poll",
  command: [process.execPath, connector, "--after", "{cursor}", "--query", "{query}", "--limit", "{limit}"],
  config: [
    {
      key: "query",
      label: "Search query",
      placeholder: "in:inbox -in:chats",
      type: "string",
    },
    { key: "pollMs", label: "Poll interval (ms)", placeholder: "300000", type: "number" },
    { key: "limit", label: "Messages per poll", placeholder: "25", type: "number" },
  ],
  poll: ({ stdout }) => parseContextItems(stdout),
  validate: (config) => {
    if (config.query !== undefined && typeof config.query !== "string") return ["query must be a string"];
    return undefined;
  },
};

export default plugin;
