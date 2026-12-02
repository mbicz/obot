import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Agent, Attention, Card } from "../../../contract/index.ts";

type IconName = "home" | "room" | "bot" | "attention" | "task" | "clock" | "memory" | "skills" | "activity" | "settings";

const ICON_PATHS: Record<IconName, ReactNode> = {
  home: <><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V21h14V9.5" /><path d="M10 21v-6h4v6" /></>,
  room: <><path d="M4 5h16v11H9l-5 4V5Z" /><path d="M8 9h8M8 12h5" /></>,
  bot: <><rect x="4" y="8" width="16" height="11" rx="3" /><path d="M12 8V4M9 4h6" /><circle cx="9" cy="13" r="1" /><circle cx="15" cy="13" r="1" /><path d="M9 16h6" /></>,
  attention: <><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 9v5M12 17.5v.5" /></>,
  task: <><path d="M5 4h14v16H5z" /><path d="M8 9h8M8 13h8M8 17h5" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  memory: <><path d="M12 3a7 7 0 0 0-7 7v3a7 7 0 0 0 14 0v-3a7 7 0 0 0-7-7Z" /><path d="M9 10h6M9 14h4" /><path d="M12 3v18" /></>,
  skills: <><path d="M4 4h7v16H4zM13 4h7v16h-7z" /><path d="M7 8h1M7 12h1M16 8h1M16 12h1" /></>,
  activity: <><path d="M3 12h4l2 6 4-14 2 8h6" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" /></>,
};

export function Icon({ name, className }: { name: IconName; className?: string }): ReactNode {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  );
}

/** Display name for an agent id, with a stable fallback while the roster loads. */
export function agentName(agents: Agent[], id: string): string {
  return agents.find((agent) => agent.id === id)?.name ?? (id === "owner" ? "You" : "Agent");
}

export function agentHandle(agents: Agent[], id: string): string {
  return agents.find((agent) => agent.id === id)?.chat.handles[0] ?? id.slice(0, 10);
}

/** AHP room parts carry their speaker in the part id: `part_<agentId>_<entryId>`. */
export function partSpeaker(partId: string, agents: Agent[]): string | undefined {
  return agents.find((agent) => partId.startsWith(`part_${agent.id}_`))?.id;
}

export function formatTime(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-4)}` : value;
}

/** Readable form of an enum or slug: `in_review` → `In review`. */
export function humanize(value: string): string {
  const text = value.replace(/[_-]+/g, " ").trim();
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** `1 node` / `2 nodes`, so counts never read like a broken template. */
export function count(value: number, singular: string, plural = `${singular}s`): string {
  return `${value} ${value === 1 ? singular : plural}`;
}

/** Drop a markdown card that only repeats text already shown as the item body. */
export function visibleCards(text: string, cards: Card[]): Card[] {
  const body = text.trim();
  return cards.filter((card) => !(card.kind === "markdown" && body.includes(card.text.trim())));
}

/** The one obot mark: the sidebar, the welcome screen and the empty room. */
export function BrandMark({ size = "sm" }: { size?: "sm" | "md" | "lg" }): ReactNode {
  return <span className={`brand-mark brand-mark-${size}`} aria-hidden="true" />;
}

/** A person-shaped avatar: initials, a stable hue, and a presence dot. */
export function Avatar({ name, id, size = "md", state }: {
  name: string;
  id: string;
  size?: "sm" | "md" | "lg";
  state?: string;
}): ReactNode {
  const initials = name.split(/\s+/).filter(Boolean).map((word) => word[0]!.toUpperCase()).slice(0, 2).join("") || "?";
  let hue = 0;
  for (const char of id) hue = (hue * 31 + char.charCodeAt(0)) % 360;
  return (
    <span className={`avatar avatar-${size}`} style={{ "--hue": hue } as CSSProperties} data-state={state ?? "active"} aria-hidden="true">
      {initials}
      <i className={`avatar-presence presence-${state ?? "active"}`} />
    </span>
  );
}

export function presenceLabel(state?: string): string {
  if (state === "paused") return "away";
  if (state === "archived") return "archived";
  return "available";
}

/** Minimal safe markdown: paragraphs, lists, fenced code, inline code and bold. */
export function Markdown({ text }: { text: string }): ReactNode {
  const blocks: ReactNode[] = [];
  const lines = String(text ?? "").split("\n");
  let paragraph: string[] = [];
  let code: string[] | null = null;
  let list: string[] | null = null;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push(<p key={`p-${blocks.length}`}>{inline(paragraph.join(" "))}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push(
      <ul key={`ul-${blocks.length}`}>
        {list.map((item, index) => (
          <li key={index}>{inline(item)}</li>
        ))}
      </ul>,
    );
    list = null;
  };

  for (const line of lines) {
    if (code) {
      if (line.trim().startsWith("```")) {
        blocks.push(
          <pre key={`pre-${blocks.length}`}>
            <code>{code.join("\n")}</code>
          </pre>,
        );
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (line.trim().startsWith("```")) {
      flushParagraph();
      flushList();
      code = [];
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      list ??= [];
      list.push(bullet[1] ?? "");
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    paragraph.push(line.trim());
  }
  if (code) {
    blocks.push(
      <pre key={`pre-${blocks.length}`}>
        <code>{code.join("\n")}</code>
      </pre>,
    );
  }
  flushParagraph();
  flushList();
  return <div className="md">{blocks}</div>;
}

let attachmentSrc: (url: string) => string = (url) => url;

/** App wires this to the API client so local attachments carry the bearer token. */
export function setAttachmentSrc(fn: (url: string) => string): void {
  attachmentSrc = fn;
}

function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|!\[[^\]]*\]\(([^)\s]+)\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith("`")) {
      nodes.push(<code key={nodes.length}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**")) {
      nodes.push(<strong key={nodes.length}>{token.slice(2, -2)}</strong>);
    } else {
      const url = match[2]!;
      const alt = /^!\[([^\]]*)\]/.exec(token)?.[1] ?? "";
      nodes.push(
        <img
          key={nodes.length}
          className="md-image"
          src={attachmentSrc(url)}
          alt={alt}
          loading="lazy"
          data-testid="chat-image"
        />,
      );
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export interface CardActions {
  onOpenTask?: (task: string) => void;
  onAnswerAttention?: (attention: Attention["id"], option: string) => void;
}

export function CardView({ card, actions }: { card: Card; actions?: CardActions }): ReactNode {
  switch (card.kind) {
    case "markdown":
      return (
        <div className="card card-markdown">
          <Markdown text={card.text} />
        </div>
      );
    case "task":
      return (
        <button
          type="button"
          className="card card-task card-clickable"
          onClick={() => actions?.onOpenTask?.(card.task)}
        >
          <span className="card-title">{card.title}</span>
          <span className="card-meta">
            {card.state} · {shortId(card.agent)}
          </span>
        </button>
      );
    case "approval":
      return (
        <div className="card card-approval">
          <div className="card-title">{card.question}</div>
          <div className="card-options">
            {card.options.map((option) => (
              <button
                key={option}
                type="button"
                className="btn btn-small"
                onClick={() => actions?.onAnswerAttention?.(card.attention, option)}
              >
                {option}
              </button>
            ))}
          </div>
        </div>
      );
    case "decision":
      return (
        <div className="card">
          <div className="card-title">{card.title}</div>
          <div className="card-meta">choice={card.choice}</div>
          <div className="card-table">
            {Object.entries(card.distribution).map(([key, value]) => (
              <div className="card-row" key={key}>
                {key}: {value}
              </div>
            ))}
          </div>
        </div>
      );
    case "diff":
      return (
        <div className="card">
          {card.files.map((file) => (
            <div key={file.path}>
              <div className="card-title">{file.path}</div>
              <pre className="card-pre">{file.patch}</pre>
            </div>
          ))}
        </div>
      );
    case "pr":
      return (
        <div className="card">
          <div className="card-title">
            {card.repo}#{card.number} {card.title}
          </div>
          <div className="card-meta">{card.state}</div>
        </div>
      );
    case "ci":
      return (
        <div className="card">
          <div className="card-title">
            {card.repo} {card.ref} {card.state}
          </div>
          {card.checks.map((check) => (
            <div className="card-row" key={check.name}>
              {check.name}: {check.state}
            </div>
          ))}
        </div>
      );
    case "table":
      return (
        <div className="card">
          <div className="card-table">
            <div className="card-row card-head">{card.columns.join(" | ")}</div>
            {card.rows.map((row, index) => (
              <div className="card-row" key={index}>
                {row.join(" | ")}
              </div>
            ))}
          </div>
        </div>
      );
    case "session-link":
      return (
        <div className="card">
          <div className="card-title">{card.label}</div>
          <div className="card-meta">{shortId(card.run)}</div>
        </div>
      );
    default:
      return <div className="card">{JSON.stringify(card)}</div>;
  }
}

export function StateBadge({ state }: { state: string }): ReactNode {
  return <span className={`state-badge state-${state}`}>{humanize(state)}</span>;
}

/**
 * Poll a loader. `loading` is true only until the first attempt settles, so a
 * page can show one placeholder instead of an empty state that flashes away.
 */
export function usePolling(
  load: () => Promise<void> | void,
  intervalMs: number,
  deps: unknown[],
): { refresh: () => void; error: string | undefined; loading: boolean } {
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const mounted = useRef(true);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    const run = () => {
      Promise.resolve(loadRef.current())
        .then(() => mounted.current && setError(undefined))
        .catch((cause: unknown) => mounted.current && setError(String(cause)))
        .finally(() => mounted.current && setLoading(false));
    };
    run();
    const timer = setInterval(run, intervalMs);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { refresh: () => void loadRef.current(), error, loading };
}

export function Panel({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <section className="panel">
      <h2 className="panel-title">{title}</h2>
      {children}
    </section>
  );
}

/**
 * First paint of a page that has no data yet. Every page renders it until its
 * first load settles, so "nothing here" is never shown while a request is in
 * flight and a screen never appears blank.
 */
export function Loading({ children = "Loading" }: { children?: ReactNode }): ReactNode {
  return (
    <div className="loading-line" role="status" aria-live="polite" data-testid="loading">
      <span className="loading-dots" aria-hidden="true"><i /><i /><i /></span>
      <span>{children}…</span>
    </div>
  );
}

/**
 * The "nothing here yet" line. `loading` swaps it for the placeholder so the
 * empty copy cannot appear before the first response arrives.
 */
export function Empty({ children, loading }: { children: ReactNode; loading?: boolean }): ReactNode {
  if (loading) return <Loading />;
  return <div className="empty-line">{children}</div>;
}

export function ErrorLine({ children }: { children?: ReactNode }): ReactNode {
  if (!children) return null;
  return <div className="error-line">{children}</div>;
}
