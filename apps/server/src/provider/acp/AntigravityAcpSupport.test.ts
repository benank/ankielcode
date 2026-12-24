import { ANTIGRAVITY_DEFAULT_MODEL } from "@ankielcode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { applyAntigravityAcpModelSelection } from "./AntigravityAcpSupport.ts";

it.effect("keeps the live default and accepts new models from the advertised model selector", () =>
  Effect.gen(function* () {
    const selected: string[] = [];
    const apply = (model: string) =>
      applyAntigravityAcpModelSelection({
        model,
        defaultModel: "old",
        runtime: {
          getConfigOptions: Effect.succeed([
            {
              type: "select",
              category: "model",
              id: "engine",
              name: "Model",
              currentValue: "current",
              options: ["old", "current", "new"].map((value) => ({ value, name: value })),
            },
          ]),
          setModel: (value) =>
            Effect.sync(() => {
              selected.push(value);
            }),
          setConfigOption: () => Effect.die("unexpected fallback"),
        },
        mapError: (cause) => cause,
      });
    assert.strictEqual(yield* apply(ANTIGRAVITY_DEFAULT_MODEL), "current");
    assert.strictEqual(yield* apply("new"), "new");
    assert.deepEqual(selected, ["new"]);
  }),
);
