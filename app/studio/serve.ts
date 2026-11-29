import type { Server, ServerWebSocket } from "bun";
import { pathToFileURL } from "node:url";

/**
 * Studio static server + same-origin proxy.
 *
 * A browser opened through a tunnel (cmux, an ingress, a remote desktop) often
 * cannot reach the backend's loopback address, and an HTTPS page cannot call
 * plain-HTTP `127.0.0.1`. Serving `/v1` and `/ahp` from the Studio origin keeps
 * the console usable without mixed-content or network-namespace surprises.
 */
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

const dist = process.env.OBOT_STUDIO_DIST
  ? pathToFileURL(`${process.env.OBOT_STUDIO_DIST.replace(/\/+$/, "")}/`)
  : new URL("./dist/", import.meta.url);
const port = Number(Bun.env.OBOT_STUDIO_PORT ?? 5174);
const host = Bun.env.OBOT_STUDIO_HOST ?? "127.0.0.1";
const backend = (Bun.env.OBOT_API ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const backendUrl = new URL(backend);
const backendWs = new URL(backend);
backendWs.protocol = backendUrl.protocol === "https:" ? "wss:" : "ws:";
backendWs.pathname = "/ahp";

interface ProxyData {
  upstream?: WebSocket;
  queue: string[];
  query: string;
}

/** AHP frames are JSON-RPC text; decode binary frames defensively. */
function frameText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return String(data);
}

function contentType(path: string): string {
  return contentTypes[path.slice(path.lastIndexOf("."))] ?? "application/octet-stream";
}

async function html(): Promise<Response> {
  const source = await Bun.file(new URL("index.html", dist)).text();
  const injected = source.replace(
    "</head>",
    '<script>window.__OBOT_SAME_ORIGIN__=true;</script></head>',
  );
  return new Response(injected, {
    headers: { "content-type": contentTypes[".html"]! },
  });
}

async function proxyHttp(req: Request, url: URL): Promise<Response> {
  const target = `${backend}${url.pathname}${url.search}`;
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("connection");
  const upstream = await fetch(target, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    // SSE and long-running AHP HTTP calls must stream, not buffer.
    signal: req.signal,
  }).catch((error: unknown) => {
    return new Response(`Backend unreachable: ${String(error)}`, { status: 502 });
  });
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

const server: Server<ProxyData> = Bun.serve({
  port,
  hostname: host,
  async fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/v1/")) return proxyHttp(req, url);

    if (url.pathname === "/ahp" && req.method === "GET") {
      const upgraded = server.upgrade(req, { data: { queue: [], query: url.search } });
      if (upgraded) return undefined;
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.includes("\0") || pathname.split("/").includes("..")) {
      return new Response("Not Found", { status: 404 });
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const file = new URL(relative, dist);
    if (!file.href.startsWith(dist.href)) return new Response("Not Found", { status: 404 });
    const asset = Bun.file(file);
    if (await asset.exists()) {
      if (relative.endsWith("index.html")) return html();
      return new Response(req.method === "HEAD" ? null : asset, {
        headers: { "content-type": contentType(file.pathname) },
      });
    }
    // Client-side routes resolve to the same shell. Missing assets stay 404s.
    if (!relative.includes(".")) return html();
    return new Response("Not Found", { status: 404 });
  },
  websocket: {
    open(ws: ServerWebSocket<ProxyData>) {
      const target = new URL(backendWs.toString());
      target.search = ws.data.query;
      const upstream = new WebSocket(target.toString());
      ws.data.upstream = upstream;
      upstream.addEventListener("open", () => {
        for (const message of ws.data.queue.splice(0)) upstream.send(message);
      });
      upstream.addEventListener("message", (event) => {
        ws.send(frameText(event.data));
      });
      upstream.addEventListener("close", () => {
        ws.close();
      });
      upstream.addEventListener("error", () => {
        ws.close();
      });
    },
    message(ws: ServerWebSocket<ProxyData>, message: string | Buffer) {
      const text = frameText(message);
      const upstream = ws.data.upstream;
      if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(text);
      else ws.data.queue.push(text);
    },
    close(ws: ServerWebSocket<ProxyData>) {
      ws.data.upstream?.close();
    },
  },
});

console.log(`obot studio serving http://${host}:${server.port} (proxy ${backend})`);
