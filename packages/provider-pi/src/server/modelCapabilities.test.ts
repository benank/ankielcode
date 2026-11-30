import { describe, expect, it } from "vite-plus/test";

import { piModelCapabilities } from "./modelCapabilities.ts";

const HIGH_ONLY = {
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high" },
};

function thinkingChoices(model: unknown, defaultThinkingLevel: unknown) {
  const descriptor = piModelCapabilities(model, defaultThinkingLevel).optionDescriptors?.find(
    (candidate) => candidate.id === "thinking",
  );
  return descriptor?.type === "select"
    ? descriptor.options.map(({ id, isDefault }) => (isDefault ? `${id}*` : id))
    : null;
}

describe("piModelCapabilities thinking levels", () => {
  it.each([
    ["one level, no Pi default", HIGH_ONLY, undefined, ["high*"]],
    ["one level, Pi default hidden", HIGH_ONLY, "medium", ["high*"]],
    [
      "many levels, no Pi default",
      { reasoning: true },
      undefined,
      ["off", "minimal", "low", "medium", "high"],
    ],
    [
      "many levels, Pi default",
      { reasoning: true },
      "low",
      ["off", "minimal", "low*", "medium", "high"],
    ],
    ["no reasoning", { reasoning: false }, "high", null],
  ])("%s", (_name, model, defaultLevel, expected) => {
    expect(thinkingChoices(model, defaultLevel)).toEqual(expected);
  });
});
