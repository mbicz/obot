const port = Number(Bun.env.OBOT_WEB_PORT) || 5173;
const dir = import.meta.dir;

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const server = Bun.serve({
  port,
  fetch(req) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const { pathname } = new URL(req.url);
    const entry = STATIC[pathname];
    if (!entry) return new Response("Not Found", { status: 404 });
    const headers = { "Content-Type": entry.type };
    if (req.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(Bun.file(`${dir}/${entry.file}`), { status: 200, headers });
  },
});

console.log(`obot web serving on http://127.0.0.1:${server.port}`);
