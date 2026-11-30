import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Delivery, DeliveryId, OutboundWebhook, ServerEvent, WebhookId } from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";

/**
 * Outbound webhooks and their delivery queue.
 *
 * Every published server event is fanned out to the webhooks registered for it.
 * The queue row is written before the HTTP call, so a crash or a slow receiver
 * leaves a retryable delivery instead of a lost notification. Receivers verify
 * the standard-webhooks signature: `HMAC-SHA256(secret, "<id>.<timestamp>.<body>")`.
 */

export interface OutboxOptions {
  /** Injected for tests; defaults to the global fetch. */
  send?: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;
  now?: () => number;
  /** Backoff before each retry; the length is the attempt budget. */
  retryDelaysMs?: number[];
}

export const DEFAULT_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000];

/** A URL-safe secret the owner keeps; only its hash is stored for display. */
export function newWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("base64url")}`;
}

export function fingerprintSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

/** Standard-webhooks v1 signature over id, timestamp and the exact body bytes. */
export function signDelivery(secret: string, id: string, timestamp: string, body: string): string {
  const digest = createHmac("sha256", secret).update(`${id}.${timestamp}.${body}`).digest("base64");
  return `v1,${digest}`;
}

/**
 * Standard Webhooks receiver check, including the five-minute replay window.
 * `nowMs` is a parameter so the window is testable without waiting.
 */
export function verifyStandardWebhook(
  credential: string,
  headers: Headers,
  raw: string,
  nowMs = Date.now(),
): { ok: boolean; reason?: string } {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signature = headers.get("webhook-signature");
  if (!id || !timestamp || !signature) return { ok: false, reason: "missing webhook signature headers" };
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 300) {
    return { ok: false, reason: "stale webhook timestamp" };
  }
  const key = Buffer.from(credential.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest();
  for (const entry of signature.split(" ")) {
    const [version, value] = entry.split(",");
    if (version !== "v1" || !value) continue;
    const candidate = Buffer.from(value, "base64");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return { ok: true };
  }
  return { ok: false, reason: "signature does not match" };
}

export function verifyDelivery(secret: string, id: string, timestamp: string, body: string, signature: string): boolean {
  const expected = signDelivery(secret, id, timestamp, body);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class Outbox {
  readonly #send: NonNullable<OutboxOptions["send"]>;
  readonly #now: () => number;
  readonly #delays: number[];
  #timer?: ReturnType<typeof setInterval>;
  #draining = false;

  constructor(private readonly ledger: Ledger, options: OutboxOptions = {}) {
    this.#send = options.send ?? (async (url, init) => {
      const response = await fetch(url, init);
      return { ok: response.ok, status: response.status };
    });
    this.#now = options.now ?? Date.now;
    this.#delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  register(input: { url: string; events: string[] }): { webhook: OutboundWebhook; secret: string } {
    const url = new URL(input.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("webhook url must be http(s)");
    const events = [...new Set(input.events)].filter((event) => typeof event === "string" && event.trim());
    if (events.length === 0) throw new Error("at least one event type is required");
    const secret = newWebhookSecret();
    const webhook = this.ledger.createWebhook({ url: url.toString(), events, secret, fingerprint: fingerprintSecret(secret) });
    return { webhook, secret };
  }

  /** Enqueue a delivery for every webhook subscribed to the event's type. */
  ingest(events: ServerEvent[]): DeliveryId[] {
    if (events.length === 0) return [];
    const hooks = this.ledger.activeWebhooks();
    if (hooks.length === 0) return [];
    const created: DeliveryId[] = [];
    for (const event of events) {
      for (const hook of hooks) {
        if (!hook.events.includes(event.type)) continue;
        created.push(this.ledger.enqueueDelivery({
          webhook: hook.id,
          url: hook.url,
          seq: event.seq,
          type: event.type,
          body: JSON.stringify(event),
        }));
      }
    }
    return created;
  }

  /** Deliver what is due. Returns the number of attempts made. */
  async drain(limit = 20): Promise<number> {
    if (this.#draining) return 0;
    this.#draining = true;
    try {
      const secrets = new Map<string, string>(this.ledger.activeWebhooks().map((hook) => [hook.id, hook.secret]));
      const due = this.ledger.dueDeliveries(limit, new Date(this.#now()).toISOString());
      let attempts = 0;
      for (const delivery of due) {
        const secret = secrets.get(delivery.webhook);
        if (!secret) continue;
        attempts += 1;
        await this.#attempt(delivery, secret);
      }
      return attempts;
    } finally {
      this.#draining = false;
    }
  }

  async #attempt(
    delivery: { id: DeliveryId; webhook: WebhookId; url: string; seq: number; type: string; body: string; attempts: number },
    secret: string,
  ): Promise<void> {
    const timestamp = String(Math.floor(this.#now() / 1000));
    try {
      const result = await this.#send(delivery.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "obot-outbox/1",
          "webhook-id": delivery.id,
          "webhook-timestamp": timestamp,
          "webhook-signature": signDelivery(secret, delivery.id, timestamp, delivery.body),
          "webhook-event": delivery.type,
        },
        body: delivery.body,
      });
      if (result.ok) {
        this.ledger.markDelivered(delivery.id);
        this.ledger.setWebhookState(delivery.webhook, "active");
        return;
      }
      this.#retry(delivery, `receiver returned ${result.status}`);
    } catch (error) {
      this.#retry(delivery, error instanceof Error ? error.message : String(error));
    }
  }

  #retry(
    delivery: { id: DeliveryId; webhook: WebhookId; attempts: number },
    error: string,
  ): void {
    const attempt = delivery.attempts + 1;
    const delay = this.#delays[attempt - 1];
    if (delay === undefined) {
      this.ledger.markFailed(delivery.id, error, undefined, attempt);
      this.ledger.setWebhookState(delivery.webhook, "failing", error);
      return;
    }
    this.ledger.markFailed(delivery.id, error, new Date(this.#now() + delay).toISOString(), attempt);
    if (attempt >= 2) this.ledger.setWebhookState(delivery.webhook, "failing", error);
  }

  /** Owner retry: reset the row and attempt once immediately. */
  async retry(id: DeliveryId): Promise<Delivery | undefined> {
    const reset = this.ledger.retryDelivery(id);
    if (!reset) return undefined;
    await this.drain(1);
    return this.ledger.deliveryById(id);
  }

  start(intervalMs = 1_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.drain().catch((error) => console.error("[outbox] drain failed", error));
    }, intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
