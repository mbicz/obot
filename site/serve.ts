/** Static landing page. Run with `bun site/serve.ts`. */
const root = new URL(".", import.meta.url).pathname;

Bun.serve({
  hostname: process.env.OBOT_SITE_HOST ?? "0.0.0.0",
  port: Number(process.env.OBOT_SITE_PORT ?? 5175),
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/" || path === "/index.html") {
      return new Response(Bun.file(`${root}index.html`), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`[obot] site http://0.0.0.0:${process.env.OBOT_SITE_PORT ?? 5175}`);
