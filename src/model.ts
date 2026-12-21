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

export interface ModelClient {
  /** One model call with no tools. Throws `SpendCapError` when the call would cross the night's cap. */
  ask(input: { name: string; instructions: string; prompt: string }): Promise<string>;
  /** What every call through this client has cost so far, including `initialSpend`. */
  spent(): OmegaSpend;
  readonly maxUsd: number;
}

export interface ModelClientOptions {
  provider: ModelProvider;
  /** The cap in US dollars for all calls of this client. */
  maxUsd: number;
  /** Price for the provider's model, when Omega has none built in. */
  price?: ModelPrice;
  /** Spend already made earlier in the same night (a restart), so the cap covers the whole night. */
  initialSpend?: OmegaSpend;
}

/**
 * A model client whose calls all go through one Omega spend ledger. The ledger checks the worst-case cost of each call
 * before it is made (fail closed), so no call fires that could take the night past `maxUsd`.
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
  return {
    maxUsd: options.maxUsd,
    spent: () => ledger.snapshot(),
    async ask({ name, instructions, prompt }) {
      const output = await runAgent({ name, instructions, model: provider.id }, prompt, { providers: [provider] });
      return typeof output.content === "string" ? output.content : JSON.stringify(output.content);
    },
  };
}

/** The provider named by `config.reviewModel`, with its key read from the vendor's environment variable. */
export function providerFromConfig(config: NightWatchConfig): ModelProvider | undefined {
  return config.reviewModel === undefined ? undefined : createProviderFromModel(config.reviewModel);
}
