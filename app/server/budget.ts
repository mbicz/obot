import type { Budget, WorkspaceId } from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";
import type { Reply } from "./providers.ts";

/**
 * Budget enforcement.
 *
 * Spend is tracked in a `spend` row per workspace and calendar month. The price
 * is an estimate, because provider pricing changes and a self-hosted model is
 * free: tokens come from the provider's `usage` when it reports them, else from
 * the character count. Everything here is deterministic and unit-testable.
 */

export interface ModelPrice {
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
}

/** A mid-range hosted model. Override with OBOT_PRICE_INPUT/OBOT_PRICE_OUTPUT. */
export const DEFAULT_PRICE: ModelPrice = { inputPerMTok: 3, outputPerMTok: 15 };

export type BudgetState = "ok" | "warn" | "exhausted";

export interface BudgetStatus {
  workspace: WorkspaceId;
  limit: number;
  spent: number;
  state: BudgetState;
  /** New turns may start. False only when paused at an exhausted budget. */
  allow: boolean;
  /** Route to the small model instead of the brain. */
  useSmall: boolean;
  mode: Budget["onExhausted"];
}

/** Calendar month in UTC, the period a monthly budget resets on. */
export function periodOf(at: Date = new Date()): string {
  return at.toISOString().slice(0, 7);
}

/** Rough token count for text without a tokenizer: four characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function usageTokens(usage: unknown): { input: number; output: number } | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const value = usage as Record<string, unknown>;
  const input = value.prompt_tokens ?? value.input_tokens;
  const output = value.completion_tokens ?? value.output_tokens;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  return { input, output };
}

/** Price one reply, preferring the provider's own token counts. */
export function priceReply(input: string, reply: Reply, price: ModelPrice = DEFAULT_PRICE): number {
  const reported = usageTokens(reply.usage);
  const promptTokens = reported?.input ?? estimateTokens(input);
  const completionTokens = reported?.output ?? estimateTokens(reply.text);
  return (promptTokens * price.inputPerMTok + completionTokens * price.outputPerMTok) / 1_000_000;
}

/**
 * The gate for one workspace. A missing or non-positive budget means no limit:
 * the owner never set one, so nothing is blocked or downgraded.
 */
export function budgetState(spent: number, budget: Budget | undefined): Omit<BudgetStatus, "workspace"> {
  const limit = budget?.monthly.amount ?? 0;
  if (!budget || limit <= 0) {
    return { limit: 0, spent, state: "ok", allow: true, useSmall: false, mode: "pause" };
  }
  const ratio = spent / limit;
  if (ratio >= 1) {
    return {
      limit, spent, state: "exhausted",
      allow: budget.onExhausted === "notify",
      useSmall: false,
      mode: budget.onExhausted,
    };
  }
  if (ratio * 100 >= budget.warnAt) {
    return { limit, spent, state: "warn", allow: true, useSmall: true, mode: budget.onExhausted };
  }
  return { limit, spent, state: "ok", allow: true, useSmall: false, mode: budget.onExhausted };
}

export class BudgetExhausted extends Error {
  constructor(readonly workspace: WorkspaceId, readonly status: BudgetStatus) {
    super(`Monthly budget exhausted for ${workspace}: spent ${status.spent.toFixed(4)} of ${status.limit}`);
  }
}

export class BudgetService {
  constructor(
    private readonly ledger: Ledger,
    private readonly options: { price?: ModelPrice; clock?: () => Date } = {},
  ) {}

  #period(): string {
    return periodOf(this.options.clock?.() ?? new Date());
  }

  status(workspace: WorkspaceId): BudgetStatus {
    const budget = this.ledger.getWorkspace(workspace)?.budget;
    const spent = this.ledger.spendFor(workspace, this.#period());
    return { workspace, ...budgetState(spent, budget) };
  }

  /**
   * Add the price of one reply to this month's spend. In `notify` mode the
   * first crossing of the limit appends one durable notice, so the owner sees
   * the overrun on the feed without a notice per turn.
   */
  charge(workspace: WorkspaceId, input: string, reply: Reply): number {
    const amount = priceReply(input, reply, this.options.price ?? DEFAULT_PRICE);
    const period = this.#period();
    const total = this.ledger.addSpend(workspace, period, amount);
    const budget = this.ledger.getWorkspace(workspace)?.budget;
    if (budget && budget.onExhausted === "notify" && budget.monthly.amount > 0 && total >= budget.monthly.amount) {
      // Written once per period: the ledger de-duplicates on the notice text,
      // so switching a budget to notify later still tells the owner.
      this.ledger.noticeBudget(workspace, period, total, budget.monthly.amount, "notify");
    }
    return amount;
  }
}
