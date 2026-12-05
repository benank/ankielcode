import {
  isProviderAvailable,
  type ProviderInstanceId,
  type ServerProvider,
} from "@ankielcode/contracts";
import { exhaustedUsageWindow, usageWindowsForModel } from "@ankielcode/shared/usageLimits";
import * as Schema from "effect/Schema";

import {
  type AdaptationScorer,
  type OnlineAdaptation,
  slotOf,
  softmaxEligible,
} from "./adaptation.ts";

/** Layer 2 of `factorized.PreferencePolicy`: weights, candidate profiles, and live-state terms. */
export const PolicyJson = Schema.Struct({
  task_features: Schema.Array(Schema.String),
  candidate_features: Schema.Array(Schema.String),
  weights: Schema.Array(Schema.Array(Schema.Number)),
  temperature: Schema.Number,
  subscription_beta: Schema.Number,
  usage_beta: Schema.Number,
  usage_knee: Schema.Number,
  abstain_threshold: Schema.Number,
  candidates: Schema.Record(
    Schema.String,
    Schema.Struct({
      vector: Schema.Array(Schema.Number),
      quota_pool: Schema.String,
      provider: Schema.String,
      daily_driver: Schema.Boolean,
      /** Model-family slot that learned preferences attach to; inferred from the id when absent. */
      slot: Schema.optional(Schema.String),
    }),
  ),
});
export type PolicyJson = typeof PolicyJson.Type;

export type TaskProbs = Readonly<Record<string, Readonly<Record<string, number>>>>;

export interface CandidateState {
  readonly blocked: boolean;
  /** Busiest unreset window that limits this model, as a fraction in [0, 1]. */
  readonly usedFraction: number;
  readonly planWeight: number;
}

export interface RankedCandidate {
  readonly modelId: string;
  readonly probability: number;
  readonly score: number;
}

export interface RoutingDecision {
  readonly selectedModel: string | null;
  readonly confidence: number;
  readonly abstain: boolean;
  /** The best-scoring model is blocked, so `selectedModel` is a failover pick. */
  readonly fallback: boolean;
  readonly blocked: ReadonlyArray<string>;
  readonly reason: string;
  readonly ranked: ReadonlyArray<RankedCandidate>;
}

export const NEUTRAL_PLAN_WEIGHT = 0.5;

const PLAN_WEIGHTS = {
  free: 0,
  plus: 0.25,
  api: 0.25,
  pro: 0.5,
  max: 0.75,
  max_5x: 0.75,
  max_20x: 1,
  ultra: 1,
} as const;

/**
 * Subscription weight of a provider account from its `auth.label`. ChatGPT Pro tiers map by
 * price onto the Claude tiers; business, team, and enterprise seats stay neutral.
 */
export const planWeight = (label: string | undefined): number => {
  const plan = (label ?? "").toLowerCase();
  const key: keyof typeof PLAN_WEIGHTS | undefined = /api key|bedrock/.test(plan)
    ? "api"
    : /\bultra\b|max\s*20x|\bpro\s*(?:200|500)\b/.test(plan)
      ? "ultra"
      : /max\s*5x|\bpro\s*100\b/.test(plan)
        ? "max_5x"
        : /\bmax\b/.test(plan)
          ? "max"
          : /\bpro\b/.test(plan)
            ? "pro"
            : /\b(?:plus|go)\b/.test(plan)
              ? "plus"
              : /\bfree\b/.test(plan)
                ? "free"
                : undefined;
  return key === undefined ? NEUTRAL_PLAN_WEIGHT : PLAN_WEIGHTS[key];
};

// Provider slugs that serve a policy candidate under another name.
const MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "inkling-pi": "inkling-2-mini",
};

const candidateIdOf = (slug: string) => {
  const name = slug.slice(slug.lastIndexOf("/") + 1);
  return MODEL_ALIASES[name] ?? name;
};

export class RouterPolicy implements AdaptationScorer {
  readonly json: PolicyJson;
  readonly modelIds: ReadonlyArray<string>;
  readonly slots: ReadonlyArray<string>;
  readonly temperature: number;
  private readonly taskFeature: ReadonlyArray<(probs: TaskProbs, isSubagent: boolean) => number>;

  constructor(json: PolicyJson) {
    this.json = json;
    this.modelIds = Object.keys(json.candidates);
    this.slots = this.modelIds.map((modelId) => json.candidates[modelId]!.slot ?? slotOf(modelId));
    this.temperature = json.temperature;
    this.taskFeature = json.task_features.map(taskFeature);
    const rows = json.weights.length;
    const columns = json.candidate_features.length;
    if (rows !== json.task_features.length || json.weights.some((row) => row.length !== columns)) {
      throw new Error("Policy weights do not match its feature lists.");
    }
    if (Object.values(json.candidates).some((candidate) => candidate.vector.length !== columns)) {
      throw new Error("Policy candidate vectors do not match its candidate features.");
    }
  }

  /** The adaptation slot a provider model slug belongs to. */
  slotOfModel(slug: string): string {
    const modelId = candidateIdOf(slug);
    const candidate = this.json.candidates[modelId];
    return candidate === undefined ? slotOf(modelId) : (candidate.slot ?? slotOf(modelId));
  }

  taskVector = (probs: TaskProbs, isSubagent: boolean): ReadonlyArray<number> =>
    this.taskFeature.map((feature) => feature(probs, isSubagent));

  /** Candidate states in `modelIds` order; a model without live state is neutral and eligible. */
  candidateStates(states: ReadonlyMap<string, CandidateState>): ReadonlyArray<CandidateState> {
    return this.modelIds.map(
      (modelId) =>
        states.get(modelId) ?? {
          blocked: false,
          usedFraction: 0,
          planWeight: NEUTRAL_PLAN_WEIGHT,
        },
    );
  }

  baseScores = (
    t: ReadonlyArray<number>,
    states: ReadonlyArray<CandidateState>,
  ): ReadonlyArray<number> => {
    const { json } = this;
    const tw = json.candidate_features.map((_, j) =>
      t.reduce((sum, value, i) => sum + value * json.weights[i]![j]!, 0),
    );
    const at = (name: string) => t[json.task_features.indexOf(name)] ?? 0;
    const gate = ((1 - at("domain=ml_ai")) * (1 - at("read_only")) * (1 - at("sub_x_clear"))) ** 2;
    return this.modelIds.map((modelId, index) => {
      const candidate = json.candidates[modelId]!;
      const state = states[index]!;
      let score = candidate.vector.reduce((sum, value, j) => sum + value * tw[j]!, 0);
      if (candidate.daily_driver) {
        score += json.subscription_beta * (state.planWeight - NEUTRAL_PLAN_WEIGHT) * gate;
      }
      if (!state.blocked) {
        const pressure = Math.max(
          0,
          (state.usedFraction - json.usage_knee) / (1 - json.usage_knee),
        );
        score -= json.usage_beta * pressure ** 2;
      }
      return score;
    });
  };

  decide(input: {
    readonly taskProbs: TaskProbs;
    readonly isSubagent: boolean;
    readonly states: ReadonlyMap<string, CandidateState>;
    readonly adaptation?: { readonly state: OnlineAdaptation; readonly nowMs: number };
  }): RoutingDecision {
    const t = this.taskVector(input.taskProbs, input.isSubagent);
    const states = this.candidateStates(input.states);
    const scores =
      input.adaptation === undefined
        ? this.baseScores(t, states)
        : input.adaptation.state.scores(this, t, states, input.adaptation.nowMs);
    const rows = this.modelIds.map((modelId, i) => ({
      modelId,
      score: scores[i]!,
      blocked: states[i]!.blocked,
    }));
    const blocked = rows.filter((row) => row.blocked).map((row) => row.modelId);
    if (blocked.length === rows.length) {
      return {
        selectedModel: null,
        confidence: 0,
        abstain: true,
        fallback: blocked.length > 0,
        blocked,
        reason: "no eligible model",
        ranked: [],
      };
    }
    const best = rows.reduce((top, row) => (row.score > top.score ? row : top));
    const probabilities = softmaxEligible(
      scores,
      rows.map((row) => row.blocked),
      this.temperature,
    );
    const ranked = rows
      .flatMap((row, i) =>
        row.blocked
          ? []
          : [{ modelId: row.modelId, probability: probabilities[i]!, score: row.score }],
      )
      .toSorted((a, b) => b.probability - a.probability);
    const top = ranked[0]!;
    const abstain = top.probability < this.json.abstain_threshold;
    return {
      selectedModel: top.modelId,
      confidence: top.probability,
      abstain,
      fallback: best.blocked,
      blocked,
      reason: abstain ? "low confidence" : best.blocked ? "preferred model quota-blocked" : "",
      ranked,
    };
  }
}

const SUBAGENT_OPEN = ["exploratory_open", "complex_multi_step"] as const;

function taskFeature(name: string): (probs: TaskProbs, isSubagent: boolean) => number {
  const p = (probs: TaskProbs, head: string, option: string) => {
    const value = probs[head]?.[option];
    if (value === undefined) throw new Error(`Task probabilities lack ${head}=${option}.`);
    return value;
  };
  const sub = (isSubagent: boolean) => (isSubagent ? 1 : 0);
  switch (name) {
    case "bias":
      return () => 1;
    case "is_subagent":
      return (_, isSubagent) => sub(isSubagent);
    case "read_only":
      return (probs) => p(probs, "is_read_only_or_review", "true");
    case "needs_frontier":
      return (probs) => p(probs, "needs_frontier", "true");
    case "sub_x_clear":
      return (probs, isSubagent) => sub(isSubagent) * p(probs, "subagent_clarity", "clear_scoped");
    case "sub_x_open_or_multi":
      return (probs, isSubagent) =>
        sub(isSubagent) *
        SUBAGENT_OPEN.reduce((sum, option) => sum + p(probs, "subagent_clarity", option), 0);
    case "sub_x_read_only":
      return (probs, isSubagent) => sub(isSubagent) * p(probs, "is_read_only_or_review", "true");
  }
  const separator = name.indexOf("=");
  if (separator < 0) throw new Error(`Unknown policy task feature ${name}.`);
  const head = name.slice(0, separator);
  const option = name.slice(separator + 1);
  return (probs) => p(probs, head, option);
}

export interface RouteExclusions {
  readonly excludeProviderInstanceIds?: ReadonlyArray<string> | undefined;
  readonly excludeModels?: ReadonlyArray<string> | undefined;
  /** The project's enablement filter: Auto never picks an instance it rejects. */
  readonly allowInstance?: ((instanceId: ProviderInstanceId) => boolean) | undefined;
}

export interface LiveCandidates {
  readonly states: ReadonlyMap<string, CandidateState>;
  /** Where each eligible candidate runs: its least-used un-exhausted provider instance. */
  readonly offers: ReadonlyMap<string, { readonly instanceId: string; readonly model: string }>;
}

const zeroSpendCapBlocks = (provider: ServerProvider) =>
  provider.usageLimits?.zeroSpendCap === true &&
  !provider.usageLimits.windows.some((window) => window.kind !== "monthly");

/**
 * The authoritative eligibility filter, outside the model: a candidate is blocked unless some
 * enabled, available, signed-in instance of its driver offers it with no exhausted window
 * (account-wide or model-specific) and no blocking $0 spend cap.
 */
export const liveCandidates = (input: {
  readonly policy: RouterPolicy;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
  readonly exclusions?: RouteExclusions;
}): LiveCandidates => {
  const excludedInstances = new Set(input.exclusions?.excludeProviderInstanceIds ?? []);
  const excludedModels = new Set(input.exclusions?.excludeModels ?? []);
  const states = new Map<string, CandidateState>();
  const offers = new Map<string, { readonly instanceId: string; readonly model: string }>();
  for (const modelId of input.policy.modelIds) {
    const driver = input.policy.json.candidates[modelId]!.provider;
    const served = input.providers.flatMap((provider) =>
      provider.driver === driver
        ? provider.models
            .filter((model) => candidateIdOf(model.slug) === modelId)
            .map((model) => ({ provider, slug: model.slug }))
        : [],
    );
    const eligible = excludedModels.has(modelId)
      ? []
      : served.filter(
          ({ provider, slug }) =>
            provider.enabled &&
            provider.installed &&
            provider.auth.status !== "unauthenticated" &&
            isProviderAvailable(provider) &&
            !excludedInstances.has(provider.instanceId) &&
            (input.exclusions?.allowInstance?.(provider.instanceId) ?? true) &&
            !excludedModels.has(slug) &&
            !zeroSpendCapBlocks(provider) &&
            exhaustedUsageWindow(provider, input.now, slug) === undefined,
        );
    const usage = eligible.map((offer) => ({
      ...offer,
      used:
        Math.max(
          0,
          ...usageWindowsForModel(offer.provider, input.now, offer.slug).map((window) =>
            Math.min(window.usedPercent, 100),
          ),
        ) / 100,
    }));
    const best = usage.reduce<(typeof usage)[number] | undefined>(
      (top, offer) => (top === undefined || offer.used < top.used ? offer : top),
      undefined,
    );
    const planSources = (eligible.length > 0 ? eligible : served).flatMap(({ provider }) =>
      provider.auth.label === undefined ? [] : [planWeight(provider.auth.label)],
    );
    states.set(modelId, {
      blocked: best === undefined,
      usedFraction: best?.used ?? 0,
      planWeight: planSources.length > 0 ? Math.max(...planSources) : NEUTRAL_PLAN_WEIGHT,
    });
    if (best !== undefined) {
      offers.set(modelId, { instanceId: best.provider.instanceId, model: best.slug });
    }
  }
  return { states, offers };
};
