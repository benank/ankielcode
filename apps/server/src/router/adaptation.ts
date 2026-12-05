import * as Schema from "effect/Schema";

import type { CandidateState, TaskProbs } from "./policy.ts";

/**
 * Local online preference adaptation on top of the frozen policy, ported from ankiel-router's
 * `adaptation.py`. Each model-family slot owns a residual weight vector over the task features:
 *
 *   score(model) = policy_score(model) + gate(t) * clamp(t . decay(dW[slot]), +-max_adjustment)
 *
 * The arithmetic order matches the Python so `testdata/adaptationParity.json` holds to 1e-9.
 */

const SIGNAL_WEIGHTS = {
  explicit_start: 0.5,
  multi_turn_complete: 1.5,
  switch_to: 1.5,
  override_auto: 1.0,
  switch_away: -2.0,
  inherited: 0.0,
} as const;
export type AdaptationSignal = keyof typeof SIGNAL_WEIGHTS;

const DAY_MS = 86_400_000;
const STATE_VERSION = 1;

const DEFAULT_CONFIG = {
  learning_rate: 0.05,
  half_life_days: 14.0,
  // A 25-prompt curiosity burst cannot move Auto; two weeks of steady use still reaches the clamp.
  daily_budget: 0.05,
  negative_daily_budget: 0.1,
  max_delta: 0.5,
  max_adjustment: 0.6,
};
type AdaptationConfig = typeof DEFAULT_CONFIG;

const LedgerEntry = Schema.Tuple([Schema.Number, Schema.Number]);

/** `OnlineAdaptation.to_json()`, plus a lifetime count of applied steps. */
export const AdaptationStateJson = Schema.Struct({
  version: Schema.Number,
  task_features: Schema.Array(Schema.String),
  config: Schema.optional(
    Schema.Struct({
      learning_rate: Schema.optional(Schema.Number),
      half_life_days: Schema.optional(Schema.Number),
      daily_budget: Schema.optional(Schema.Number),
      negative_daily_budget: Schema.optional(Schema.Number),
      max_delta: Schema.optional(Schema.Number),
      max_adjustment: Schema.optional(Schema.Number),
    }),
  ),
  slots: Schema.Record(
    Schema.String,
    Schema.Struct({
      weights: Schema.Array(Schema.Number),
      updated_ms: Schema.Number,
      spent_positive: Schema.Array(LedgerEntry),
      spent_negative: Schema.Array(LedgerEntry),
    }),
  ),
  updates: Schema.optional(Schema.Number),
});
export type AdaptationStateJson = typeof AdaptationStateJson.Type;

// Learned preferences attach to the family, so a new version inherits them.
const SLOT_PATTERNS: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => string]> = [
  [/^claude-(opus|sonnet|haiku|fable)-/, (m) => `claude:${m[1]}`],
  [/^gemini-[\d.]+-([a-z]+)/, (m) => `gemini:${m[1]}`],
  [/^gpt-[\d.]+-([a-z]+)$/, (m) => `codex:${m[1]}`],
  [/^codex-(auto-review)$/, (m) => `codex:${m[1]}`],
  [/^inkling-[\d.]+-([a-z]+)$/, (m) => `spark:inkling-${m[1]}`],
];

/** Family slot for a model id (`claude-opus-6-0` -> `claude:opus`); the id itself if unknown. */
export const slotOf = (modelId: string): string => {
  for (const [pattern, slot] of SLOT_PATTERNS) {
    const match = pattern.exec(modelId);
    if (match !== null) return slot(match);
  }
  return modelId;
};

/** The frozen policy as adaptation sees it: candidate slots and its unadapted scores. */
export interface AdaptationScorer {
  readonly slots: ReadonlyArray<string>;
  readonly temperature: number;
  readonly taskVector: (probs: TaskProbs, isSubagent: boolean) => ReadonlyArray<number>;
  readonly baseScores: (
    t: ReadonlyArray<number>,
    states: ReadonlyArray<CandidateState>,
  ) => ReadonlyArray<number>;
}

export interface AdaptationStep {
  readonly slot: string;
  readonly signal: AdaptationSignal;
  readonly raw: number;
  readonly applied: number;
  readonly p: number | null;
  readonly skipped:
    | "no-op signal"
    | "slot not a candidate"
    | "slot not eligible"
    | "specialty row"
    | "daily budget spent"
    | null;
}

interface SlotState {
  weights: ReadonlyArray<number>;
  updatedMs: number;
  spentPositive: ReadonlyArray<readonly [number, number]>;
  spentNegative: ReadonlyArray<readonly [number, number]>;
}

/** Probabilities over eligible candidates, 0 for blocked ones. */
export const softmaxEligible = (
  scores: ReadonlyArray<number>,
  blocked: ReadonlyArray<boolean>,
  temperature: number,
): ReadonlyArray<number> => {
  const eligible = scores.flatMap((score, i) => (blocked[i] ? [] : [score / temperature]));
  if (eligible.length === 0) return scores.map(() => 0);
  const top = Math.max(...eligible);
  const exps = scores.map((score, i) => (blocked[i] ? 0 : Math.exp(score / temperature - top)));
  let total = 0;
  exps.forEach((value, i) => {
    if (!blocked[i]) total = total + value;
  });
  return exps.map((value) => value / total);
};

export class OnlineAdaptation {
  readonly config: AdaptationConfig;
  readonly taskFeatures: ReadonlyArray<string>;
  private readonly slots = new Map<string, SlotState>();
  private updates: number;

  private constructor(
    config: AdaptationConfig,
    taskFeatures: ReadonlyArray<string>,
    updates: number,
  ) {
    this.config = config;
    this.taskFeatures = taskFeatures;
    this.updates = updates;
  }

  static empty(taskFeatures: ReadonlyArray<string>): OnlineAdaptation {
    return new OnlineAdaptation(DEFAULT_CONFIG, taskFeatures, 0);
  }

  /** A state saved for other task features cannot be mapped, so it loads as the baseline. */
  static fromJson(data: AdaptationStateJson, taskFeatures: ReadonlyArray<string>) {
    const config = { ...DEFAULT_CONFIG };
    for (const key of Object.keys(DEFAULT_CONFIG) as Array<keyof AdaptationConfig>) {
      const value = data.config?.[key];
      if (value !== undefined) config[key] = value;
    }
    const out = new OnlineAdaptation(config, taskFeatures, data.updates ?? 0);
    if (
      data.version !== STATE_VERSION ||
      data.task_features.length !== taskFeatures.length ||
      data.task_features.some((name, i) => name !== taskFeatures[i])
    ) {
      return out;
    }
    for (const [slot, state] of Object.entries(data.slots)) {
      out.slots.set(slot, {
        weights: state.weights,
        updatedMs: state.updated_ms,
        spentPositive: state.spent_positive,
        spentNegative: state.spent_negative,
      });
    }
    return out;
  }

  toJson(): AdaptationStateJson {
    return {
      version: STATE_VERSION,
      task_features: this.taskFeatures,
      config: this.config,
      slots: Object.fromEntries(
        [...this.slots.entries()]
          .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([slot, state]) => [
            slot,
            {
              weights: state.weights,
              updated_ms: state.updatedMs,
              spent_positive: state.spentPositive,
              spent_negative: state.spentNegative,
            },
          ]),
      ),
      updates: this.updates,
    };
  }

  /** Applied (nonzero) steps since the last reset. */
  get updateCount(): number {
    return this.updates;
  }

  /** Slots whose learned weights are not all zero. */
  get adaptedSlots(): ReadonlyArray<string> {
    return [...this.slots.entries()]
      .filter(([, state]) => state.weights.some((weight) => weight !== 0))
      .map(([slot]) => slot)
      .toSorted();
  }

  get lastUpdatedMs(): number | null {
    let latest: number | null = null;
    for (const state of this.slots.values()) {
      if (latest === null || state.updatedMs > latest) latest = state.updatedMs;
    }
    return latest;
  }

  /** The policy's general-work gate: specialty rows (ML, read-only, clear subagents) are guardrails. */
  gate(t: ReadonlyArray<number>): number {
    const at = (name: string) => {
      const index = this.taskFeatures.indexOf(name);
      return index < 0 ? 0 : t[index]!;
    };
    return ((1 - at("domain=ml_ai")) * (1 - at("read_only")) * (1 - at("sub_x_clear"))) ** 2;
  }

  decayFactor(slot: string, nowMs: number): number {
    const state = this.slots.get(slot);
    if (state === undefined) return 0;
    const dt = nowMs - state.updatedMs;
    if (dt <= 0) return 1;
    return 0.5 ** (dt / (this.config.half_life_days * DAY_MS));
  }

  weights(slot: string, nowMs: number): ReadonlyArray<number> {
    const state = this.slots.get(slot);
    if (state === undefined) return this.taskFeatures.map(() => 0);
    const factor = this.decayFactor(slot, nowMs);
    return state.weights.map((weight) => weight * factor);
  }

  adjustment(slot: string, t: ReadonlyArray<number>, nowMs: number): number {
    if (!this.slots.has(slot)) return 0;
    const w = this.weights(slot, nowMs);
    let total = 0;
    t.forEach((value, i) => {
      total = total + value * w[i]!;
    });
    const cap = this.config.max_adjustment;
    return Math.min(cap, Math.max(-cap, total));
  }

  scores(
    scorer: AdaptationScorer,
    t: ReadonlyArray<number>,
    states: ReadonlyArray<CandidateState>,
    nowMs: number,
  ): ReadonlyArray<number> {
    const base = scorer.baseScores(t, states);
    const g = this.gate(t);
    return base.map((score, i) => score + g * this.adjustment(scorer.slots[i]!, t, nowMs));
  }

  /** One quota-masked step on `slot` for `signal`. */
  update(
    scorer: AdaptationScorer,
    input: {
      readonly taskProbs: TaskProbs;
      readonly isSubagent: boolean;
      readonly states: ReadonlyArray<CandidateState>;
      readonly slot: string;
      readonly signal: AdaptationSignal;
      readonly nowMs: number;
    },
  ): AdaptationStep {
    const { slot, signal, nowMs, states } = input;
    const weight: number = SIGNAL_WEIGHTS[signal];
    const skip = (skipped: AdaptationStep["skipped"]): AdaptationStep => ({
      slot,
      signal,
      raw: 0,
      applied: 0,
      p: null,
      skipped,
    });
    if (weight === 0) return skip("no-op signal");
    const index = scorer.slots.indexOf(slot);
    if (index < 0) return skip("slot not a candidate");
    if (states[index]!.blocked) return skip("slot not eligible");
    const t = scorer.taskVector(input.taskProbs, input.isSubagent);
    const g = this.gate(t);
    if (g === 0) return skip("specialty row");
    const p = softmaxEligible(
      this.scores(scorer, t, states, nowMs),
      states.map((state) => state.blocked),
      scorer.temperature,
    )[index]!;
    const config = this.config;
    // d score / d dW = gate * t, so the step is scaled by the gate like the score is.
    const raw = config.learning_rate * weight * (weight > 0 ? 1 - p : p) * g;
    let state = this.slots.get(slot);
    if (state === undefined) {
      state = {
        weights: this.taskFeatures.map(() => 0),
        updatedMs: nowMs,
        spentPositive: [],
        spentNegative: [],
      };
      this.slots.set(slot, state);
    }
    const ledgerKey = weight > 0 ? "spentPositive" : "spentNegative";
    const ledger = state[ledgerKey].filter(([at]) => nowMs - at < DAY_MS);
    let spent = 0;
    for (const [, magnitude] of ledger) spent = spent + magnitude;
    const budget = weight > 0 ? config.daily_budget : config.negative_daily_budget;
    const room = Math.max(0, budget - spent);
    const applied = Math.sign(raw) * Math.min(Math.abs(raw), room);
    const factor = this.decayFactor(slot, nowMs);
    state.weights = state.weights.map((w, i) =>
      Math.min(config.max_delta, Math.max(-config.max_delta, w * factor + applied * t[i]!)),
    );
    state.updatedMs = Math.max(state.updatedMs, nowMs);
    state[ledgerKey] = applied === 0 ? ledger : [...ledger, [nowMs, Math.abs(applied)]];
    if (applied !== 0) this.updates += 1;
    return { slot, signal, raw, applied, p, skipped: applied === 0 ? "daily budget spent" : null };
  }

  reset(): void {
    this.slots.clear();
    this.updates = 0;
  }
}
