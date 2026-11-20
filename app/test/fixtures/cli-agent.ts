import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic CLI agent fixture. It accepts a prompt as an argument, prints a JSON session
 * locator, and appends every prompt to a per-session file so a resume shell-out can prove it
 * continued the same session.
 */
const args = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const session = value("--session") ?? `cli-${crypto.randomUUID()}`;
const prompt = value("--prompt") ?? await new Response(Bun.stdin.stream()).text();
const dir = process.env.FIXTURE_STATE ?? "/tmp/obot-cli-fixture";
mkdirSync(dir, { recursive: true });
const file = join(dir, `${session}.json`);
const history: string[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
history.push(prompt);
writeFileSync(file, JSON.stringify(history));

if (prompt.includes("SLEEP")) await Bun.sleep(5_000);

const disposition = history.length === 1 && prompt.includes("WAIT:")
  ? { kind: "waiting", on: "check" }
  : prompt.includes("ASK:")
    ? { kind: "blocked", question: "Which target?", options: ["staging", "production"] }
    : { kind: "done", summary: "cli fixture done" };

console.log(JSON.stringify({
  session_id: session,
  text: `echo:${prompt}`,
  history: history.length,
  disposition,
}));
