import type { ContextItem, SourcePlugin } from "../app/server/plugin.ts";

/**
 * Generic push plugin. A webhook posts `{ text, kind?, where?, actor?, ... }` or
 * `{ items: [...] }`; the body becomes context and nothing else. Plugins are
 * self-contained modules: they never import runtime code from the core.
 */
function item(value: Record<string, unknown>): ContextItem | undefined {
  const text = typeof value.text === "string" ? value.text.trim() : "";
  if (!text) return undefined;
  const raw = value.observation;
  const selected = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
  const observation = selected
    && (selected.contract === "ci-green" || selected.contract === "pr-approved" || selected.contract === "pr-merged")
    ? {
      contract: selected.contract,
      ...(typeof selected.ref === "string" && selected.ref ? { ref: selected.ref } : {}),
      ...(typeof selected.text === "string" && selected.text ? { text: selected.text } : {}),
    } as ContextItem["observation"]
    : undefined;
  return {
    id: typeof value.id === "string" && value.id ? value.id : `ctx_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
    text,
    kind: typeof value.kind === "string" ? value.kind : "message",
    where: typeof value.where === "string" ? value.where : "default",
    actor: typeof value.actor === "string" ? value.actor : undefined,
    isBot: value.isBot === true,
    at: typeof value.at === "string" ? value.at : undefined,
    url: typeof value.url === "string" ? value.url : undefined,
    threads: Array.isArray(value.threads) ? value.threads.filter((entry): entry is string => typeof entry === "string") : undefined,
    ...(observation ? { observation } : {}),
  };
}

const plugin: SourcePlugin = {
  id: "webhook",
  name: "Webhook",
  description: "Accept a generic JSON body and turn it into context.",
  mode: "push",
  config: [
    { key: "secret", label: "Shared secret", placeholder: "optional", secret: true },
  ],
  ingest: ({ body }): ContextItem[] => {
    const items = Array.isArray(body.items) ? body.items : [body];
    return items.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const context = item(entry as Record<string, unknown>);
      return context ? [context] : [];
    });
  },
  sample: () => ({ text: "Sample context", kind: "message", where: "webhook", actor: "sample" }),
};

export default plugin;
