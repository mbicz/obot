/**
 * A2UI 1.0 renderer core.
 *
 * The wire shape follows the published envelope schema: every message is one
 * JSON object with exactly one of `createSurface`, `updateComponents`,
 * `updateDataModel` or `deleteSurface`. Components are an adjacency list rooted
 * at the component with id `root`; dynamic values are `{"@path": "/..."}` or
 * `{"@call": "..."}`. The catalog is the A2UI Basic Catalog.
 *
 * Surfaces reach the Studio as fenced ```a2ui blocks in an agent reply, so the
 * AHP markdown part and the Management API `text` field stay the only durable
 * transport. The fence is stripped before the prose renders.
 */

export const BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

export interface A2uiComponent {
  id: string;
  component: string;
  [key: string]: unknown;
}

export interface CreateSurface {
  surfaceId: string;
  catalogId?: string;
  sendDataModel?: boolean;
  components?: A2uiComponent[];
  dataModel?: unknown;
}

export interface UpdateComponents {
  surfaceId: string;
  components: A2uiComponent[];
}

export interface UpdateDataModel {
  surfaceId: string;
  path?: string;
  value: unknown;
}

export interface DeleteSurface {
  surfaceId: string;
}

export type A2uiEnvelope =
  | { version?: string; createSurface: CreateSurface }
  | { version?: string; updateComponents: UpdateComponents }
  | { version?: string; updateDataModel: UpdateDataModel }
  | { version?: string; deleteSurface: DeleteSurface };

export interface A2uiSurface {
  id: string;
  catalogId: string;
  components: Record<string, A2uiComponent>;
  dataModel: unknown;
  sendDataModel: boolean;
}

export interface A2uiAction {
  name: string;
  context?: Record<string, unknown>;
}

type DynamicValue = unknown;

function pointerParts(pointer: string): string[] {
  return pointer
    .replace(/^\//, "")
    .split("/")
    .filter(Boolean)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function atPath(model: unknown, pointer: string): unknown {
  if (!pointer || pointer === "/") return model;
  let cursor: unknown = model;
  for (const part of pointerParts(pointer)) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) cursor = cursor[Number(part)];
    else if (typeof cursor === "object") cursor = (cursor as Record<string, unknown>)[part];
    else return undefined;
  }
  return cursor;
}

export function writePath(model: unknown, pointer: string, value: unknown): unknown {
  return setAtPath(model, pointer, value);
}

function setAtPath(model: unknown, pointer: string, value: unknown): unknown {
  if (!pointer || pointer === "/") return value;
  const parts = pointerParts(pointer);
  const root: unknown = model && typeof model === "object" ? structuredClone(model) : {};
  let cursor = root as Record<string, unknown>;
  for (let index = 0; index < parts.length - 1; index++) {
    const key = parts[index]!;
    const next = cursor[key];
    if (!next || typeof next !== "object") cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts.at(-1)!] = value;
  return root;
}

function truthy(value: unknown): boolean {
  if (value && typeof value === "object" && "valid" in (value as Record<string, unknown>)) {
    return Boolean((value as { valid?: unknown }).valid);
  }
  return Boolean(value);
}

/** Evaluate the Basic Catalog functions the Studio uses. */
function callFunction(
  call: { "@call": string; args?: Record<string, unknown> },
  model: unknown,
  scope: unknown,
  index: number | undefined,
): unknown {
  const args = resolve(call.args ?? {}, model, scope, index) as Record<string, unknown>;
  switch (call["@call"]) {
    case "@index":
      return (index ?? 0) + Number(args.offset ?? 0);
    case "formatString":
      return formatString(String(args.value ?? ""), model, scope, index);
    case "required":
      return !(args.value === null || args.value === undefined || args.value === "" || (Array.isArray(args.value) && args.value.length === 0));
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(args.value ?? ""));
    case "regex":
      try {
        return new RegExp(String(args.pattern ?? ""), "u").test(String(args.value ?? ""));
      } catch {
        return false;
      }
    case "length": {
      const length = String(args.value ?? "").length;
      return (args.min === undefined || length >= Number(args.min)) && (args.max === undefined || length <= Number(args.max));
    }
    case "numeric": {
      const number = Number(args.value);
      if (!Number.isFinite(number)) return false;
      return (args.min === undefined || number >= Number(args.min)) && (args.max === undefined || number <= Number(args.max));
    }
    case "and":
      return Array.isArray(args.values) && args.values.every(truthy);
    case "or":
      return Array.isArray(args.values) && args.values.some(truthy);
    case "not":
      return !truthy(args.value);
    case "formatNumber":
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: args.decimals === undefined ? undefined : Number(args.decimals),
        maximumFractionDigits: args.decimals === undefined ? undefined : Number(args.decimals),
        useGrouping: args.grouping !== false,
      }).format(Number(args.value));
    case "formatDate": {
      const date = new Date(String(args.value ?? ""));
      return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
    }
    case "pluralize": {
      const category = new Intl.PluralRules().select(Number(args.value));
      return String((args as Record<string, unknown>)[category] ?? args.other ?? "");
    }
    default:
      return undefined;
  }
}

function parseArgs(source: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of source.split(",")) {
    const [rawKey, ...rest] = pair.split(":");
    if (!rawKey || rest.length === 0) continue;
    const key = rawKey.trim();
    const raw = rest.join(":").trim();
    if (/^['"].*['"]$/.test(raw)) out[key] = raw.slice(1, -1);
    else if (/^-?\d+(\.\d+)?$/.test(raw)) out[key] = Number(raw);
    else if (raw === "true" || raw === "false") out[key] = raw === "true";
    else if (raw === "null") out[key] = null;
    else out[key] = { "@path": raw };
  }
  return out;
}

function formatString(template: string, model: unknown, scope: unknown, index: number | undefined): string {
  return template.replace(/\$\{([^}]+)\}/g, (_match, expression: string) => {
    const value = expression.trim();
    if (value === "@index") return String(callFunction({ "@call": "@index" }, model, scope, index));
    if (/^["'].*["']$/.test(value)) return value.slice(1, -1);
    if (/^-?\d+(\.\d+)?$/.test(value)) return value;
    if (value === "true" || value === "false" || value === "null") return value;
    const fn = /^([A-Za-z_@][\w@]*)\s*\((.*)\)$/.exec(value);
    if (fn) return String(callFunction({ "@call": fn[1]!, args: parseArgs(fn[2] ?? "") }, model, scope, index) ?? "");
    return String(resolve({ "@path": value }, model, scope) ?? "");
  });
}

/**
 * Resolve a dynamic value against the data model. Relative paths resolve
 * against `scope`, which a list template sets to the current item.
 */
export function resolve(value: DynamicValue, model: unknown, scope?: unknown, index?: number): unknown {
  if (Array.isArray(value)) return value.map((entry) => resolve(entry, model, scope, index));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record["@path"] === "string") {
      const path = record["@path"];
      return atPath(path.startsWith("/") ? model : scope ?? model, path);
    }
    if (typeof record["@call"] === "string") return callFunction(record as { "@call": string; args?: Record<string, unknown> }, model, scope, index);
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, resolve(entry, model, scope, index)]));
  }
  return value;
}

/** A failed `@checks` rule is a user-visible message under the component. */
export function checkMessages(component: A2uiComponent, model: unknown, scope?: unknown, index?: number): string[] {
  const checks = component["@checks"];
  if (!Array.isArray(checks)) return [];
  return checks
    .filter((check) => check && typeof check === "object" && !truthy(resolve((check as { condition?: unknown }).condition, model, scope, index)))
    .map((check) => String((check as { message?: unknown }).message ?? "Invalid value"));
}

export function applyEnvelope(surfaces: Record<string, A2uiSurface>, envelope: A2uiEnvelope): Record<string, A2uiSurface> {
  const next = { ...surfaces };
  if ("createSurface" in envelope) {
    const surface = envelope.createSurface;
    next[surface.surfaceId] = {
      id: surface.surfaceId,
      catalogId: surface.catalogId ?? BASIC_CATALOG,
      components: Object.fromEntries((surface.components ?? []).map((component) => [component.id, component])),
      dataModel: surface.dataModel ?? {},
      sendDataModel: surface.sendDataModel ?? false,
    };
    return next;
  }
  if ("updateComponents" in envelope) {
    const surface = next[envelope.updateComponents.surfaceId];
    if (!surface) return next;
    next[surface.id] = {
      ...surface,
      components: {
        ...surface.components,
        ...Object.fromEntries(envelope.updateComponents.components.map((component) => [component.id, component])),
      },
    };
    return next;
  }
  if ("updateDataModel" in envelope) {
    const update = envelope.updateDataModel;
    const surface = next[update.surfaceId];
    if (!surface) return next;
    next[surface.id] = { ...surface, dataModel: setAtPath(surface.dataModel, update.path ?? "/", update.value) };
    return next;
  }
  if ("deleteSurface" in envelope) delete next[envelope.deleteSurface.surfaceId];
  return next;
}

export function applyEnvelopes(existing: Record<string, A2uiSurface>, envelopes: A2uiEnvelope[]): Record<string, A2uiSurface> {
  return envelopes.reduce(applyEnvelope, existing);
}

function parseBody(body: string): A2uiEnvelope[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.flatMap((entry) => parseOne(entry));
    return parseOne(parsed);
  } catch {
    const envelopes: A2uiEnvelope[] = [];
    for (const line of trimmed.split("\n")) {
      if (!line.trim()) continue;
      try {
        envelopes.push(...parseOne(JSON.parse(line)));
      } catch {
        // A malformed line is dropped; the rest of the stream still renders.
      }
    }
    return envelopes;
  }
}

function parseOne(value: unknown): A2uiEnvelope[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version : "1.0";
  if (record.createSurface && typeof record.createSurface === "object") {
    return [{ version, createSurface: record.createSurface as CreateSurface }];
  }
  if (record.updateComponents && typeof record.updateComponents === "object") {
    return [{ version, updateComponents: record.updateComponents as UpdateComponents }];
  }
  if (record.updateDataModel && typeof record.updateDataModel === "object") {
    return [{ version, updateDataModel: record.updateDataModel as UpdateDataModel }];
  }
  if (record.deleteSurface && typeof record.deleteSurface === "object") {
    return [{ version, deleteSurface: record.deleteSurface as DeleteSurface }];
  }
  return [];
}

const FENCE = /```a2ui[^\n]*\r?\n([\s\S]*?)```/gi;

/** Strip A2UI fences from prose and return the envelopes they carried. */
export function splitA2ui(text: string): { text: string; envelopes: A2uiEnvelope[] } {
  const envelopes: A2uiEnvelope[] = [];
  const prose = String(text ?? "")
    .replace(FENCE, (_match, body: string) => {
      envelopes.push(...parseBody(body));
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: prose, envelopes };
}

export function surfacesFrom(text: string): { text: string; surfaces: A2uiSurface[] } {
  const { text: prose, envelopes } = splitA2ui(text);
  const surfaces = applyEnvelopes({}, envelopes);
  return { text: prose, surfaces: Object.values(surfaces) };
}

export interface WorkspaceSurfaceInput {
  workspace: { id: string; name: string };
  coordinator: string;
  agents: Array<{
    id: string;
    name: string;
    handle: string;
    state: string;
    parent?: string;
    skills: string[];
    plugins: string[];
    subscriptions: number;
  }>;
  running: number;
  attention: Array<{ id: string; task: string; question: string; kind: string; options?: string[] }>;
}

/**
 * The primary agent's live view, expressed in the same A2UI catalog the model
 * writes. Data lives in the surface data model; the components bind to it, so an
 * update is one `updateDataModel` message, not a rebuilt tree.
 */
export function workspaceSurface(input: WorkspaceSurfaceInput): A2uiSurface[] {
  const primary = input.agents.find((agent) => agent.id === input.coordinator);
  const envelopes: A2uiEnvelope[] = [{
    version: "1.0",
    createSurface: {
      surfaceId: `workspace_${input.workspace.id}`,
      catalogId: BASIC_CATALOG,
      components: [
        { id: "root", component: "Card", child: "layout" },
        {
          id: "layout",
          component: "Column",
          children: ["title", "caption", "statsDivider", "stats", "teamDivider", "teamTitle", "team", "attentionDivider", "attentionTitle", "attention", "actionsDivider", "actions"],
        },
        { id: "title", component: "Text", text: { "@call": "formatString", args: { value: "${/workspace/name}" } } },
        { id: "caption", component: "Text", variant: "caption", text: { "@call": "formatString", args: { value: "Primary agent ${/primary/name} · @${/primary/handle}" } } },
        { id: "statsDivider", component: "Divider" },
        { id: "stats", component: "Row", justify: "spaceBetween", children: ["botsStat", "runningStat", "needsStat"] },
        { id: "botsStat", component: "Text", text: { "@call": "formatString", args: { value: "${/stats/bots} bots" } } },
        { id: "runningStat", component: "Text", text: { "@call": "formatString", args: { value: "${/stats/running} in flight" } } },
        { id: "needsStat", component: "Text", text: { "@call": "formatString", args: { value: "${/stats/needs} need you" } } },
        { id: "teamDivider", component: "Divider" },
        { id: "teamTitle", component: "Text", variant: "caption", text: "Team" },
        { id: "team", component: "List", children: { path: "/agents", componentId: "agentRow" } },
        { id: "agentRow", component: "Button", variant: "borderless", child: "agentLayout", action: { event: { name: "openBot", context: { agent: { "@path": "id" } } } } },
        {
          id: "agentLayout",
          component: "Column",
          children: ["agentName", "agentMeta"],
        },
        { id: "agentName", component: "Text", text: { "@call": "formatString", args: { value: "${name}${primarySuffix}" } } },
        { id: "agentMeta", component: "Text", variant: "caption", text: { "@call": "formatString", args: { value: "@${handle} · ${state} · ${subscriptions} subs · ${skills} skills · ${plugins} plugins" } } },
        { id: "attentionDivider", component: "Divider" },
        { id: "attentionTitle", component: "Text", variant: "caption", text: "Needs you" },
        { id: "attention", component: "List", children: { path: "/attention", componentId: "attentionRow" } },
        { id: "attentionRow", component: "Button", variant: "borderless", child: "attentionLayout", action: { event: { name: "openTask", context: { task: { "@path": "task" } } } } },
        { id: "attentionLayout", component: "Column", children: ["attentionQuestion", "attentionKind"] },
        { id: "attentionQuestion", component: "Text", text: { "@call": "formatString", args: { value: "${question}" } } },
        { id: "attentionKind", component: "Text", variant: "caption", text: { "@call": "formatString", args: { value: "${kind}" } } },
        { id: "actionsDivider", component: "Divider" },
        { id: "actions", component: "Row", children: ["talkButton", "configureButton"], justify: "start" },
        { id: "talkLabel", component: "Text", text: "Talk to the room" },
        { id: "talkButton", component: "Button", variant: "primary", child: "talkLabel", action: { event: { name: "openRoom", context: { workspace: input.workspace.id } } } },
        { id: "configureLabel", component: "Text", text: "Configure bots" },
        { id: "configureButton", component: "Button", child: "configureLabel", action: { event: { name: "openBots", context: { workspace: input.workspace.id } } } },
      ],
      dataModel: {
        workspace: { name: input.workspace.name },
        primary: { name: primary?.name ?? "Coordinator", handle: primary?.handle ?? "coordinator" },
        stats: { bots: input.agents.length, running: input.running, needs: input.attention.length },
        agents: input.agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          handle: agent.handle,
          state: agent.state,
          skills: agent.skills.length,
          plugins: agent.plugins.length,
          subscriptions: agent.subscriptions,
          primarySuffix: agent.id === input.coordinator ? " · primary" : agent.parent ? " · child" : "",
        })),
        attention: input.attention.map((item) => ({ id: item.id, task: item.task, question: item.question, kind: item.kind })),
      },
    },
  }];
  return Object.values(applyEnvelopes({}, envelopes));
}
