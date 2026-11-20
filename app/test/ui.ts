import { readFileSync } from "node:fs";
import vm from "node:vm";

class FakeEl {
  children: FakeEl[] = [];
  textContent = "";
  className = "";
  style: Record<string, string> = {};
  value = "";
  disabled = false;
  scrollTop = 0;
  scrollHeight = 0;
  dateTime = "";
  handlers = new Map<string, Array<(e?: unknown) => void>>();
  readonly tag: string;

  constructor(tag: string) {
    this.tag = tag;
  }
  appendChild(n: FakeEl): FakeEl {
    this.children.push(n);
    return n;
  }
  append(...ns: FakeEl[]): void {
    for (const n of ns) this.children.push(n);
  }
  replaceChildren(): void {
    this.children = [];
  }
  setAttribute(): void {}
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
}

/**
 * Run the real shipped web/app.js against the live backend with a minimal DOM.
 * Counts chat POSTs so "no spammy hi on load" is checked on the client too.
 */
export async function runUiHarness(api: string, nonce: string, timeoutMs = 60_000): Promise<UiResult> {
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
  while (Date.now() < deadline) {
    if (thread.text().includes(`UI-${nonce}`)) break;
    await Bun.sleep(200);
  }

  const threadText = thread.text();
  return {
    ok: postsOnLoad === 0 && chatPosts === postsOnLoad + 1 && threadText.includes(`UI-${nonce}`),
    detail: `postsOnLoad=${postsOnLoad} postsAfterSubmit=${chatPosts - postsOnLoad} replyRendered=${threadText.includes(`UI-${nonce}`)}`,
    postsOnLoad,
    postsAfterSubmit: chatPosts - postsOnLoad,
    threadText,
  };
}
