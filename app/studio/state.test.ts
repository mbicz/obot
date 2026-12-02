import { strict as assert } from "node:assert";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

/**
 * Deterministic render test for the shared page states. It mounts the real
 * components in happy-dom, with no server and no timer racing, and proves the
 * three states every page must be able to show: loading before the first
 * response, the empty line afterwards, and the error line when a load fails.
 */
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const { Empty, ErrorLine, Loading, StateBadge, count, humanize, usePolling, visibleCards } = await import("./src/ui.tsx");

type Node = import("react").ReactNode;

async function mount(node: Node): Promise<{ container: HTMLElement; root: ReturnType<typeof createRoot> }> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return { container, root };
}

function text(container: HTMLElement): string {
  return (container.textContent ?? "").replace(/\s+/g, " ").trim();
}

async function until(read: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (read()) return;
    await Bun.sleep(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

// 1. Loading is an announced status region, not a silent blank.
{
  const mounted = await mount(React.createElement(Loading, null, "Loading rooms"));
  const status = mounted.container.querySelector('[data-testid="loading"]');
  assert.ok(status, "Loading renders the shared placeholder");
  assert.equal(status!.getAttribute("role"), "status");
  assert.equal(status!.getAttribute("aria-live"), "polite");
  assert.match(text(mounted.container), /Loading rooms/);
  // The default label is used when a page passes nothing.
  const plain = await mount(React.createElement(Loading, null));
  assert.match(text(plain.container), /Loading/);
  await act(async () => { mounted.root.unmount(); plain.root.unmount(); });
}

// 2. The empty copy never shows while the first request is in flight.
{
  const loading = await mount(React.createElement(Empty, { loading: true }, "No bundles in this root yet."));
  assert.ok(loading.container.querySelector('[data-testid="loading"]'), "a loading list shows the placeholder");
  assert.doesNotMatch(text(loading.container), /No bundles/);

  const settled = await mount(React.createElement(Empty, null, "No bundles in this root yet."));
  assert.equal(settled.container.querySelector('[data-testid="loading"]'), null);
  assert.equal(text(settled.container), "No bundles in this root yet.");
  await act(async () => { loading.root.unmount(); settled.root.unmount(); });
}

// 3. An error is a line above content, and it disappears with no error.
{
  const failed = await mount(React.createElement(ErrorLine, null, "GET /v1/agents failed: 500"));
  assert.equal(text(failed.container), "GET /v1/agents failed: 500");
  const clean = await mount(React.createElement(ErrorLine, null, undefined));
  assert.equal(text(clean.container), "");
  await act(async () => { failed.root.unmount(); clean.root.unmount(); });
}

// 4. usePolling starts loading, settles exactly once, and reports a failure.
function Harness({ load }: { load: () => Promise<void> | void }): Node {
  const state = usePolling(load, 60_000, []);
  return React.createElement(
    "div",
    { "data-testid": "harness" },
    state.loading ? "loading" : "ready",
    state.error ? `:${state.error}` : "",
  );
}

{
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const mounted = await mount(React.createElement(Harness, { load: () => { calls += 1; return gate; } }));
  assert.equal(text(mounted.container), "loading", "first paint is loading");
  assert.equal(calls, 1);

  await act(async () => { release(); await gate; });
  await until(() => text(mounted.container) === "ready", "loading to clear");
  assert.equal(text(mounted.container), "ready");
  await act(async () => { mounted.root.unmount(); });
}

{
  const mounted = await mount(React.createElement(Harness, {
    load: async () => { throw new Error("server unreachable"); },
  }));
  await until(() => text(mounted.container).startsWith("ready"), "failure to settle");
  assert.equal(text(mounted.container), "ready:Error: server unreachable");
  await act(async () => { mounted.root.unmount(); });
}

{
  const mounted = await mount(React.createElement("div", null,
    React.createElement(StateBadge, { state: "in_review" }),
    React.createElement(StateBadge, { state: "queued" }),
    React.createElement("span", null, humanize("approve")),
    React.createElement("span", null, count(1, "edge")),
    React.createElement("span", null, count(2, "edge")),
  ));
  const shown = text(mounted.container);
  assert.ok(shown.includes("In review"), "in_review renders as two words");
  assert.ok(shown.includes("Queued"), "queued stays capitalised");
  assert.ok(shown.includes("Approve"), "an option value renders as a word");
  assert.ok(shown.includes("1 edge") && shown.includes("2 edges"), "counts agree with their noun");
  await act(async () => { mounted.root.unmount(); });
}

// 6. A markdown card never repeats text the item already shows.
{
  const cards = [
    { kind: "markdown" as const, text: "Already in the body." },
    { kind: "markdown" as const, text: "A separate note." },
    { kind: "diff" as const, files: [{ path: "a.ts", patch: "+x" }] },
  ];
  const kept = visibleCards("Already in the body. And more.", cards);
  assert.equal(kept.length, 2, "a markdown card that repeats the body is not rendered twice");
  assert.equal(kept[0]?.kind, "markdown");
  assert.equal(kept[1]?.kind, "diff");
}

console.log("state: 6/6 checks passed");
await GlobalRegistrator.unregister();
