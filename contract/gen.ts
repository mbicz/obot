/**
 * Generates, from the typed contract:
 *  - generated/openapi.json              OpenAPI 3.1 for the Control API        (API-1)
 *  - generated/agent-tools.json          MCP tools injected into every run       (API-1)
 *  - generated/management-tools.json     MCP tools mirroring every operation     (API-6)
 *  - generated/runner-protocol.json      JSON Schema of the remote runner wire   (EXE-2)
 *  - generated/deployment.schema.json    JSON Schema of the server config        (OPS-6)
 *  - generated/scopes.json               Scope required by every operation       (API-4)
 *  - ../docs/API-REFERENCE.md            human reference with requirement tags   (API-7)
 * `bun gen.ts --check` exits 1 if any committed output is stale.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGenerator, type Config } from "ts-json-schema-generator";
import { LIMITS } from "./errors";
import { loadModel, type Element } from "./model";

/** The subset of JSON Schema this generator reads; everything else passes through untouched. */
interface Schema {
  $ref?: string;
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  const?: unknown;
  [key: string]: unknown;
}

const here = import.meta.dir;
const checkOnly = process.argv.includes("--check");

// ── schemas ──────────────────────────────────────────────────────────────
const config: Config = {
  path: join(here, "index.ts"),
  tsconfig: join(here, "tsconfig.json"),
  expose: "export",
  topRef: true,
  jsDoc: "extended",
  skipTypeCheck: true,
  additionalProperties: true,
};
const generator = createGenerator(config);
const raw: Record<string, unknown> = {};
for (const root of ["ControlApi", "AgentTools", "ServerEvent", "ApiError", "RunnerToServer", "ServerToRunner", "Deployment"]) {
  Object.assign(raw, generator.createSchema(root).definitions);
}

/** OpenAPI component names must match ^[A-Za-z0-9._-]+$; generic names come out URL-encoded. */
const rename = new Map<string, string>();
for (const name of Object.keys(raw)) rename.set(name, decodeURIComponent(name).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/_+$/, ""));

function rewrite(node: unknown, prefix: string): unknown {
  if (Array.isArray(node)) return node.map((n) => rewrite(n, prefix));
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "markdownDescription") continue;
    if (k === "$ref" && typeof v === "string") {
      const name = v.replace("#/definitions/", "");
      out.$ref = `${prefix}${rename.get(name) ?? rename.get(decodeURIComponent(name)) ?? name}`;
    } else out[k] = rewrite(v, prefix);
  }
  return out;
}

// Generator output is JSON Schema by construction; read it through the narrow Schema view.
const defs: Record<string, Schema> = {};
for (const [name, s] of Object.entries(raw)) defs[rename.get(name)!] = rewrite(s, "#/components/schemas/") as Schema;

const prop = (s: Schema | undefined, name: string): Schema | undefined => s?.properties?.[name];
/** Follow one top-level $ref (enough for parameter objects). */
const deref = (s: Schema | undefined): Schema | undefined => (s?.$ref ? defs[s.$ref.split("/").pop()!] : s);

/** Definition names reachable from any JSON value. */
function reachable(value: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) reachable(v, acc);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "$ref" && typeof v === "string") {
        const n = v.split("/").pop()!;
        if (!acc.has(n)) {
          acc.add(n);
          reachable(defs[n], acc);
        }
      } else reachable(v, acc);
    }
  }
  return acc;
}
const toDefs = (s: unknown): Schema => JSON.parse(JSON.stringify(s).replaceAll("#/components/schemas/", "#/$defs/"));
const selfContained = (root: Schema, extra: Record<string, unknown> = {}): Schema => {
  const used = reachable(root);
  return { ...toDefs(root), ...extra, $defs: Object.fromEntries([...used].sort().map((n) => [n, toDefs(defs[n])])) };
};

// ── model (summaries, tags) ──────────────────────────────────────────────
const { elements } = loadModel(here);
const ops = elements.filter((e) => e.kind === "operation");
const tools = elements.filter((e) => e.kind === "tool");
const api = defs.ControlApi;
const agentTools = defs.AgentTools;
if (!api || !agentTools) throw new Error("ControlApi/AgentTools schemas missing");

const opId = (key: string): string => {
  const [method, path] = key.split(" ") as [string, string];
  const parts = path
    .replace(/^\/v1\//, "")
    .split(/[/:]/)
    .filter(Boolean)
    .map((p) => (p.startsWith("{") ? `by_${p.slice(1, -1)}` : p));
  return [method.toLowerCase(), ...parts].join("_").replace(/[^a-z0-9_]/gi, "_");
};
const area = (key: string): string => key.split(" ")[1]!.split("/")[2]!.split(":")[0]!;

const AREAS: Record<string, string> = {
  bootstrap: "Onboarding and demo seed",
  me: "The calling token", tokens: "Owner and runner tokens", health: "Component health", metrics: "Prometheus metrics",
  workspaces: "Workspaces and views", rooms: "Explicit rooms and DMs, membership and room chat", config: "Git-backed configuration", agents: "Agents (who)", roles: "Roles (how)",
  skills: "Versioned skills", knowledge: "Read-only knowledge", templates: "Playbooks with approval gates", policies: "Prose policies, observe → auto",
  runners: "Machines hosting ACP agents", sources: "Event sources", triggers: "Schedules, event rules, checks, intents, webhooks",
  hooks: "Webhook trigger ingress", events: "Envelope intake and dispositions", tasks: "Tasks (what)", inputs: "Task input queue",
  runs: "Runs (when) and transcripts", entries: "The ledger", recall: "Search all history", query: "Read-only SQL", notes: "Curated memory",
  proposals: "Agent memory proposals", consolidations: "Staged memory rebuilds", grants: "Scoped capabilities", actions: "Brokered side effects",
  credentials: "Secrets vault (references only)", feed: "Ambient feed", attention: "Needs-you lane", outbox: "Outbound deliveries",
  notifications: "Notification preferences", usage: "Cost and budgets", exports: "Backups", imports: "Restores", stream: "Server-sent events",
  webhooks: "Outbound webhooks",
  auth: "Hosted sign-in (OIDC) and sessions", orgs: "Organizations, members and invitations", invitations: "Accepting an invitation",
};

// ── OpenAPI ──────────────────────────────────────────────────────────────
const errorResponse = (description: string) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } });
const paths: Record<string, Record<string, unknown>> = {};
for (const e of ops) {
  const [method, path] = e.name.split(" ") as [string, string];
  const shape = prop(api, e.name);
  if (!shape) throw new Error(`no schema for ${e.name}`);
  const parameters: unknown[] = [];
  for (const [name, schema] of Object.entries(deref(prop(shape, "path"))?.properties ?? {})) parameters.push({ name, in: "path", required: true, schema });
  const query = deref(prop(shape, "query"));
  const required = new Set(query?.required ?? []);
  for (const [name, schema] of Object.entries(query?.properties ?? {})) {
    parameters.push({ name, in: "query", required: required.has(name), schema, ...(schema.type === "array" ? { style: "form", explode: false } : {}) });
  }
  if (method !== "GET") parameters.push({ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 200 } });
  if (e.name === "GET /v1/stream") parameters.push({ name: "Last-Event-ID", in: "header", required: false, description: "Ledger seq to resume after.", schema: { type: "string" } });

  const res = prop(shape, "res") ?? {};
  const content =
    e.name === "GET /v1/stream"
      ? { "text/event-stream": { schema: res } }
      : e.name === "GET /v1/metrics"
        ? { "text/plain": { schema: { type: "string" } } }
        : { "application/json": { schema: res } };
  const body = prop(shape, "body");
  (paths[path] ??= {})[method.toLowerCase()] = {
    operationId: opId(e.name),
    summary: e.summary.split(". ")[0]!.replace(/\.$/, ""),
    description: e.summary,
    tags: [area(e.name)],
    parameters,
    ...(body ? { requestBody: { required: true, content: { "application/json": { schema: body } } } } : {}),
    responses: { "200": { description: "OK", content }, "4XX": errorResponse("Client error"), "5XX": errorResponse("Server error") },
    security: e.scope === "none" ? [] : [{ bearer: [] }],
    "x-obot-requirements": e.reqs,
    "x-obot-scope": e.scope,
    "x-obot-rate-class": e.limit,
  };
}
const httpRefs = reachable(paths);
const openapi = {
  openapi: "3.1.0",
  info: {
    title: "obot Control API",
    version: "1.0.0-draft",
    description: "Generated from contract/*.ts. Requirements: docs/REQUIREMENTS.md. Each operation carries x-obot-requirements, x-obot-scope and x-obot-rate-class.",
    license: { name: "Proprietary", identifier: "LicenseRef-Proprietary" },
  },
  servers: [{ url: "https://obot.local" }],
  security: [{ bearer: [] }],
  tags: [...new Set(ops.map((o) => area(o.name)))].sort().map((name) => {
    const description = AREAS[name];
    if (!description) throw new Error(`no tag description for area "${name}"`);
    return { name, description };
  }),
  paths,
  components: {
    // Only what HTTP operations reference; the runner wire and deployment config get their own files.
    schemas: Object.fromEntries(Object.entries(defs).filter(([k]) => httpRefs.has(k) || k === "ApiError")),
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
  },
};

// ── MCP tool lists ───────────────────────────────────────────────────────
const asObject = (s: Schema, key: string): Schema => (s.type === "object" ? s : { type: "object", properties: { [key]: s } });
const agentToolList = tools.map((t) => {
  const shape = prop(agentTools, t.name);
  const input = prop(shape, "in");
  const output = prop(shape, "out");
  if (!input || !output) throw new Error(`tool ${t.name} lacks in/out`);
  return { name: t.name, description: `${t.summary} [${t.reqs.join(" ")}]`, inputSchema: selfContained(asObject(input, "value")), outputSchema: selfContained(asObject(output, "result")) };
});
const managementTools = ops.map((e) => {
  const shape = prop(api, e.name)!;
  const properties: Record<string, Schema> = {};
  for (const part of ["path", "query", "body"]) {
    const p = prop(shape, part);
    if (p) properties[part] = p;
  }
  return {
    name: opId(e.name),
    description: `${e.name}: ${e.summary}`,
    inputSchema: selfContained({ type: "object", properties, required: Object.keys(properties).filter((p) => p !== "query") }),
  };
});

// ── human reference ──────────────────────────────────────────────────────
const row = (e: Element) => `| \`${e.name}\` | ${e.summary.replace(/\|/g, "\\|")} | ${e.scope ?? ""} | ${e.limit ?? ""} | ${e.reqs.join(" ")} |`;
const events = (defs.ServerEvent?.anyOf ?? []).map((s) => prop(deref(s), "type")?.const).filter((t): t is string => typeof t === "string");
const areas = [...new Set(ops.map((o) => area(o.name)))];
const md = [
  "# obot API reference (generated)",
  "",
  "Generated by `bun contract/gen.ts` from `contract/*.ts`; do not edit. Requirements are in `REQUIREMENTS.md`, journeys in `WALKTHROUGHS.md`. Machine-readable: `contract/generated/openapi.json`, `agent-tools.json`, `management-tools.json`, `runner-protocol.json`, `deployment.schema.json`.",
  "",
  `**${ops.length} operations · ${tools.length} agent tools · ${events.length} server events · ${Object.keys(openapi.components.schemas).length} schemas**`,
  "",
  "## Conventions",
  "",
  "- `Authorization: Bearer <token>`. *Scope* is the token scope required; `none` means authenticated by a URL secret or source signature.",
  "- Writes accept `Idempotency-Key`. The same key with a different body gets `idempotency_mismatch`.",
  "- Lists take `cursor` + `limit` and return `{ data, next }`.",
  "- Errors are `{ code, userMessage, detail?, idempotencyKey?, retryAfterMs? }`.",
  "- Custom verbs use `:verb`. The stream resumes with `Last-Event-ID` (= ledger seq).",
  "",
  "## Limits",
  "",
  "| Rate class | Requests/min per token |",
  "|---|---|",
  ...Object.entries(LIMITS.rate).map(([k, v]) => `| ${k} | ${v} |`),
  "",
  `Body ≤ ${LIMITS.bytes.body} B · envelope text ≤ ${LIMITS.bytes.envelopeText} B · note ≤ ${LIMITS.bytes.noteText} B · entry body ≤ ${LIMITS.bytes.entryBody} B · brief ≤ ${LIMITS.bytes.brief} B · page ≤ ${LIMITS.page.max} · SQL ${LIMITS.query.timeoutMs} ms / ${LIMITS.query.maxRows} rows · idempotency keys kept ${LIMITS.idempotencyHours} h.`,
  "",
  ...areas.flatMap((a) => [
    `## /v1/${a}: ${AREAS[a]}`,
    "",
    "| Operation | Summary | Scope | Rate | Requirements |",
    "|---|---|---|---|---|",
    ...ops.filter((o) => area(o.name) === a).map(row),
    "",
  ]),
  "## Agent tools (MCP, per run)",
  "",
  "| Tool | Summary | | | Requirements |",
  "|---|---|---|---|---|",
  ...tools.map(row),
  "",
  "## Server events (`GET /v1/stream`, outbound webhooks)",
  "",
  events.map((t) => `\`${t}\``).join(" · "),
  "",
  "## Runner wire protocol (`wss://…/v1/runner`)",
  "",
  "Runner → server: `hello`, `opened`, `acp`, `exited`, `heartbeat`, `error`. Server → runner: `welcome`, `open`, `acp`, `kill`, `probe`, `drain`. Every server control message carries the run's lease `fence`. Schema: `contract/generated/runner-protocol.json`.",
  "",
].join("\n");

// ── write or check ───────────────────────────────────────────────────────
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const wire = { $schema: "https://json-schema.org/draft/2020-12/schema", oneOf: [{ $ref: "#/$defs/RunnerToServer" }, { $ref: "#/$defs/ServerToRunner" }] };
// The server enforces the documented scope for every route from this map, so a
// new operation cannot ship with a scope that only exists in prose.
const scopeMap = Object.fromEntries(ops.map((o) => [o.name, o.scope!]));
const outputs: Array<[string, string]> = [
  [join(here, "generated/openapi.json"), json(openapi)],
  [join(here, "generated/agent-tools.json"), json({ tools: agentToolList })],
  [join(here, "generated/management-tools.json"), json({ tools: managementTools })],
  [join(here, "generated/runner-protocol.json"), json(selfContained(wire, { $defs: {} }))],
  [join(here, "generated/deployment.schema.json"), json(selfContained({ $ref: "#/components/schemas/Deployment" }, { $schema: "https://json-schema.org/draft/2020-12/schema" }))],
  [join(here, "generated/scopes.json"), json({ scopes: scopeMap })],
  [join(here, "../docs/API-REFERENCE.md"), md],
];
mkdirSync(join(here, "generated"), { recursive: true });
const stale = outputs.filter(([p, c]) => !existsSync(p) || readFileSync(p, "utf8") !== c).map(([p]) => p);
if (checkOnly) {
  if (stale.length) {
    console.error(`stale generated files (run bun gen.ts):\n${stale.join("\n")}`);
    process.exit(1);
  }
  console.log("generated files up to date");
} else {
  for (const [p, c] of outputs) writeFileSync(p, c);
  console.log(`wrote ${outputs.length} files: ${ops.length} operations, ${agentToolList.length} agent tools, ${managementTools.length} management tools, ${Object.keys(openapi.components.schemas).length} schemas`);
}
