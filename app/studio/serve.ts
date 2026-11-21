const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const dist = new URL("./dist/", import.meta.url);
const port = Number(Bun.env.OBOT_STUDIO_PORT ?? 5174);
const host = Bun.env.OBOT_STUDIO_HOST ?? "127.0.0.1";

Bun.serve({
  port,
  hostname: host,
  async fetch(req) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (pathname.includes("\0") || pathname.split("/").includes("..")) {
      return new Response("Not Found", { status: 404 });
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const file = new URL(relative, dist);
    if (!file.href.startsWith(dist.href)) return new Response("Not Found", { status: 404 });
    const asset = Bun.file(file);
    if (await asset.exists()) {
      return new Response(req.method === "HEAD" ? null : asset, {
        headers: { "content-type": contentTypes[file.pathname.slice(file.pathname.lastIndexOf("."))] ?? "application/octet-stream" },
      });
    }
    // Client-side routes resolve to the same shell. Missing assets stay 404s.
    if (!relative.includes(".")) {
      return new Response(req.method === "HEAD" ? null : Bun.file(new URL("index.html", dist)), {
        headers: { "content-type": contentTypes[".html"]! },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
});

console.log(`obot studio serving http://${host}:${port}`);
