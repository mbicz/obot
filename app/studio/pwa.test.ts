/**
 * PWA gate: the shell is installable, and the service worker never caches the
 * API, AHP or sealed transport.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${detail}`);
  if (!ok) failures++;
}

const manifest = JSON.parse(readFileSync(join(dir, "public/manifest.webmanifest"), "utf8")) as Record<string, unknown>;
check("the manifest names the install target",
  manifest.name === "obot studio" && manifest.short_name === "obot" && manifest.start_url === "/",
  String(manifest.name));
check("the app opens standalone", manifest.display === "standalone", String(manifest.display));
const icons = Array.isArray(manifest.icons) ? manifest.icons as Array<Record<string, unknown>> : [];
check("the manifest declares an icon",
  icons.length > 0 && icons.every((icon) => typeof icon.src === "string" && typeof icon.type === "string"),
  icons.map((icon) => String(icon.src)).join(","));
for (const icon of icons) {
  let exists = true;
  try {
    readFileSync(join(dir, "public", String(icon.src)), "utf8");
  } catch {
    exists = false;
  }
  check(`the icon exists: ${String(icon.src)}`, exists, exists ? "present" : "missing");
}

const html = readFileSync(join(dir, "index.html"), "utf8");
check("the shell links the manifest and theme", html.includes('rel="manifest"') && html.includes("theme-color"));
check("the shell is mobile capable", html.includes("mobile-web-app-capable") && html.includes("apple-touch-icon"));

const sw = readFileSync(join(dir, "public/sw.js"), "utf8");
check("the service worker caches the shell", sw.includes("caches.open") && sw.includes("/manifest.webmanifest"));
check("the service worker bypasses the API", sw.includes('url.pathname.startsWith("/v1/")'));
check("the service worker bypasses AHP and sealed", sw.includes('"/ahp"') && sw.includes('"/sealed"'));
check("the service worker is versioned", /const VERSION = "[^"]+"/.test(sw));

if (failures > 0) process.exit(1);
