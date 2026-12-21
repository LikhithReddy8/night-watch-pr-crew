import {
  OmegaSpendBudgetExceededError,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent,
  type ModelProvider,
  type OmegaSpend,
} from "@future-agi/omega-core";
import type { ModelPrice, NightWatchConfig } from "./config.ts";
import { REVIEW_MAX_OUTPUT_TOKENS } from "./review.ts";

export { OmegaSpendBudgetExceededError as SpendCapError };

/** The night's call limit for the Claude Code route is reached. */
export class CallCapError extends Error {
  override readonly name = "CallCapError";
}

/** What the reviewers need from a model, whichever route reaches it. */
export interface ModelClient {
  readonly kind: "api" | "claude-code";
  /** A short name for the log. */
  readonly provider: string;
  /** One model call with no tools. `step` names the work for the log. Throws when a cap is crossed (see `isCapError`). */
  ask(input: { name: string; instructions: string; prompt: string; step: string }): Promise<string>;
  /** Counters to save after every call, so a restart continues from them. */
  usage(): Record<string, number>;
  /** `spent $0.0100 of $2.00` or `3 of 120 model calls`. */
  usageLine(): string;
  /** The same, worded for the first log line after a restart. */
  priorLine(): string;
  spentUsd(): number;
  /** True for an error that means "a cap stops this call", not "this call failed". */
  isCapError(error: unknown): boolean;
  capMessage(error: unknown): string;
}

export interface ModelClientOptions {
  provider: ModelProvider;
  /** The cap in US dollars for all calls of this client. */
  maxUsd: number;
  /** Price for the provider's model, when Omega has none built in. */
  price?: ModelPrice;
  /** Spend already made earlier in the same night (a restart), so the cap covers the whole night. */
  initialSpend?: OmegaSpend;
  /** Calls already made earlier in the same night (a restart), for the usage counter. */
  initialCalls?: number;
}

/**
 * A model client for an API key, whose calls all go through one Omega spend ledger. The ledger checks the worst-case
 * cost of each call before it is made (fail closed), so no call fires that could take the night past `maxUsd`.
 */
export function createModelClient(options: ModelClientOptions): ModelClient {
  const ledger = createSpendBudgetLedger({
    policy: {
      maxRunUsd: options.maxUsd,
      reserveOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
      ...(options.price ? { priceTable: { [options.provider.id]: options.price } } : {}),
    },
    ...(options.initialSpend ? { initialSpend: options.initialSpend } : {}),
  });
  const provider = createSpendBudgetedModelProvider(options.provider, ledger);
  const cap = `$${options.maxUsd.toFixed(2)}`;
  let calls = options.initialCalls ?? 0;
  return {
    kind: "api",
    provider: options.provider.id,
    async ask({ name, instructions, prompt }) {
      calls += 1;
      const output = await runAgent({ name, instructions, model: provider.id }, prompt, { providers: [provider] });
      return typeof output.content === "string" ? output.content : JSON.stringify(output.content);
    },
    usage: () => ({ ...ledger.snapshot(), calls }),
    usageLine: () => `spent $${ledger.snapshot().usd.toFixed(4)} of ${cap}`,
    priorLine: () => `spend so far tonight: $${ledger.snapshot().usd.toFixed(4)} of ${cap}`,
    spentUsd: () => ledger.snapshot().usd,
    isCapError: (error) => error instanceof OmegaSpendBudgetExceededError,
    capMessage: (error) =>
      `the spend cap of ${cap} would be crossed (${error instanceof Error ? error.message : String(error)})`,
  };
}

/** The API provider named by `config.reviewModel`, with its key read from the vendor's environment variable. */
export function providerFromConfig(config: NightWatchConfig): ModelProvider | undefined {
  return config.reviewModel === undefined ? undefined : createProviderFromModel(config.reviewModel);
}
