import { readFileSync } from "node:fs";
import vm from "node:vm";

class FakeEl {
  children: FakeEl[] = [];
  textContent = "";
  className = "";
  style: Record<string, string> = {};
  value = "";
  disabled = false;
  hidden = false;
  scrollTop = 0;
  scrollHeight = 0;
  dateTime = "";
  checked = false;
  attrs = new Map<string, string>();
  handlers = new Map<string, Array<(e?: unknown) => void>>();
  readonly tag: string;

  constructor(tag: string) {
    this.tag = tag;
  }
  get classList() {
    const self = this;
    const has = (c: string) => self.className.split(/\s+/).filter(Boolean).includes(c);
    return {
      add: (c: string) => { if (!has(c)) self.className = (self.className + " " + c).trim(); },
      remove: (c: string) => { self.className = self.className.split(/\s+/).filter((x) => x && x !== c).join(" "); },
      contains: has,
      toggle: (c: string, force?: boolean) => {
        const want = force === undefined ? !has(c) : force;
        if (want && !has(c)) self.className = (self.className + " " + c).trim();
        if (!want) self.className = self.className.split(/\s+/).filter((x) => x && x !== c).join(" ");
        return want;
      },
    };
  }
  get dataset(): Record<string, string> { return {}; }
  appendChild(n: FakeEl): FakeEl {
    const existing = this.children.indexOf(n);
    if (existing >= 0) this.children.splice(existing, 1);
    this.children.push(n);
    return n;
  }
  append(...ns: FakeEl[]): void {
    for (const n of ns) this.appendChild(n);
  }
  replaceChildren(): void {
    this.children = [];
  }
  setAttribute(name: string, value = ""): void {
    this.attrs.set(name, String(value));
    if (name === "type" || name === "placeholder" || name === "id") (this as unknown as Record<string, unknown>)[name] = String(value);
  }
  getAttribute(name: string): string | undefined {
    return this.attrs.get(name);
  }
  remove(): void {}
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(fn);
    this.handlers.set(type, list);
  }
  /** All visible text in the rendered subtree. */
  text(): string {
    return this.textContent + this.children.map((c) => c.text()).join("");
  }
}

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly handlers = new Map<string, Array<(e?: unknown) => void>>();
  constructor(public readonly url: string) {}
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(fn);
    this.handlers.set(type, list);
  }
  close(): void {}
}

export interface UiResult {
  ok: boolean;
  detail: string;
  postsOnLoad: number;
  postsAfterSubmit: number;
  threadText: string;
  ambientOk?: boolean;
  ambientDetail?: string;
  taskListText?: string;
  attentionText?: string;
}

/**
 * Run the real shipped web/app.js against the live backend with a minimal DOM.
 * Counts chat POSTs so "no spammy hi on load" is checked on the client too.
 */
export async function runUiHarness(api: string, nonce: string, timeoutMs = 60_000, ambient = false): Promise<UiResult> {
  const byId = new Map<string, FakeEl>();
  const getEl = (id: string): FakeEl => {
    let el = byId.get(id);
    if (!el) {
      el = new FakeEl("div");
      byId.set(id, el);
    }
    return el;
  };

  let chatPosts = 0;
  const realFetch = globalThis.fetch;
  const countingFetch = (input: any, init?: any): Promise<Response> => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    const method = String(init?.method ?? "GET").toUpperCase();
    if (/\/chat$/.test(url) && method === "POST") chatPosts++;
    return realFetch(input, init);
  };

  const document = {
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const el = new FakeEl("#text");
      el.textContent = String(text);
      return el;
    },
    querySelectorAll: (_selector: string) => [] as FakeEl[],
    querySelector: (_selector: string) => null,
  };

  const sandbox: Record<string, unknown> = {
    document,
    location: { search: `?api=${encodeURIComponent(api)}` },
    EventSource: FakeEventSource,
    fetch: countingFetch,
    URLSearchParams,
    TextDecoder,
    crypto,
    console,
    setTimeout,
    clearTimeout,
  };

  const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(
    /init\(\);\s*$/,
    "globalThis.__initPromise = init();\nglobalThis.__uiState = state;",
  );
  vm.runInNewContext(source, sandbox, { timeout: 5000 });
  await (sandbox.__initPromise as Promise<void>);
  const postsOnLoad = chatPosts;

  const input = getEl("input");
  input.value = `Reply with exactly UI-${nonce}. No preamble.`;
  for (const fn of input.handlers.get("input") ?? []) fn();
  for (const fn of getEl("composer").handlers.get("submit") ?? []) fn({ preventDefault() {} });

  const thread = getEl("thread");
  const deadline = Date.now() + timeoutMs;
  const coordinatorReplied = () => thread.children.some((node) =>
    node.className.includes("msg-bot")
    && !node.className.includes("typing")
    && node.text().includes(`UI-${nonce}`));
  while (Date.now() < deadline) {
    if (coordinatorReplied()) break;
    await Bun.sleep(200);
  }

  const threadText = thread.text();
  const replyRendered = coordinatorReplied();

  let ambientOk: boolean | undefined;
  let ambientDetail: string | undefined;
  let taskListText: string | undefined;
  let attentionText: string | undefined;
  if (ambient) {
    const goal = `ASK: ${nonce} target?`;
    getEl("taskGoal").value = goal;
    for (const fn of getEl("taskForm").handlers.get("submit") ?? []) fn({ preventDefault() {} });

    const tasks = getEl("tasksList");
    const attention = getEl("attentionList");
    const deadline2 = Date.now() + timeoutMs;
    while (Date.now() < deadline2 && !tasks.text().includes(goal)) await Bun.sleep(150);
    while (Date.now() < deadline2 && !attention.text().includes("Which target")) await Bun.sleep(150);

    const staging = findButton(attention, "staging");
    if (staging) for (const fn of staging.handlers.get("click") ?? []) fn();

    while (Date.now() < deadline2 && !attention.text().includes("Nothing needs you")) await Bun.sleep(150);
    taskListText = tasks.text();
    attentionText = attention.text();
    ambientOk = taskListText.includes(goal) && attentionText.includes("Nothing needs you");
    ambientDetail = `task=${JSON.stringify(taskListText.slice(0, 240))} attention=${JSON.stringify(attentionText.slice(0, 120))}`;
  }

  return {
    ok: postsOnLoad === 0 && chatPosts === postsOnLoad + 1 && replyRendered && (ambientOk ?? true),
    detail: `postsOnLoad=${postsOnLoad} postsAfterSubmit=${chatPosts - postsOnLoad} replyRendered=${replyRendered}` +
      (ambientDetail ? ` ambient=${ambientDetail}` : ""),
    postsOnLoad,
    postsAfterSubmit: chatPosts - postsOnLoad,
    threadText,
    ambientOk,
    ambientDetail,
    taskListText,
    attentionText,
  };
}

function findButton(root: FakeEl, text: string): FakeEl | undefined {
  if (root.tag === "button" && root.text() === text) return root;
  for (const child of root.children) {
    const found = findButton(child, text);
    if (found) return found;
  }
  return undefined;
}
