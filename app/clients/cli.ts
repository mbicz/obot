export {};

const api = (process.argv.find((_, i, a) => a[i - 1] === "--api") ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const token = process.argv.find((_, i, a) => a[i - 1] === "--token") ?? "";
let ws = process.argv.find((_, i, a) => a[i - 1] === "--workspace") ?? "";
const text = process.argv.find((_, i, a) => a[i - 1] === "--text") ?? "";

if (!text) {
  console.error("usage: bun clients/cli.ts --text 'message' [--workspace ws_…] [--api http://…] [--token …]");
  process.exit(2);
}

const headers: Record<string, string> = { "content-type": "application/json" };
if (token) headers.authorization = `Bearer ${token}`;

if (!ws) {
  const page = (await (await fetch(`${api}/v1/workspaces`, { headers })).json()) as { data: Array<{ id: string }> };
  if (page.data?.length) {
    ws = page.data[0].id;
  } else {
    const created = (await (await fetch(`${api}/v1/workspaces`, {
      method: "POST", headers, body: JSON.stringify({ name: "Personal", kind: "app" }),
    })).json()) as { id: string };
    ws = created.id;
  }
}

const res = await fetch(`${api}/v1/workspaces/${ws}/chat`, {
  method: "POST",
  headers,
  body: JSON.stringify({ id: `in_${crypto.randomUUID()}`, text, via: "api" }),
});
const data = (await res.json()) as { text?: string; userMessage?: string };
if (!res.ok || typeof data.text !== "string") {
  console.error(JSON.stringify(data));
  process.exit(1);
}
console.log(data.text);
