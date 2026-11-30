import type { ModelCapabilities, ProviderOptionDescriptor } from "@ankielcode/contracts";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  getProviderOptionDescriptors,
} from "@ankielcode/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { buildTraitsTriggerDisplay, withFixedReasoningDefault } from "./modelTraits.ts";

const thinking = (
  options: Extract<ProviderOptionDescriptor, { type: "select" }>["options"],
): ProviderOptionDescriptor => ({ id: "thinking", label: "Thinking", type: "select", options });
const caps = (...optionDescriptors: ProviderOptionDescriptor[]) =>
  createModelCapabilities({ optionDescriptors });

const HIGH_ONLY = caps(thinking([{ id: "high", label: "High" }]));
const HIGH_ONLY_FLAGGED = caps(thinking([{ id: "high", label: "High", isDefault: true }]));
const MANY = caps(
  thinking([
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ]),
);
const NONE = caps();
const ONE_TIER = caps({
  id: "serviceTier",
  label: "Service Tier",
  type: "select",
  options: [{ id: "flex", label: "Flex" }],
});

function resolve(capabilities: ModelCapabilities, stored?: string) {
  const fixed = withFixedReasoningDefault(capabilities);
  const selections = stored === undefined ? undefined : [{ id: "thinking", value: stored }];
  const descriptors = getProviderOptionDescriptors({ caps: fixed, selections });
  return {
    unchanged: fixed === capabilities,
    label: buildTraitsTriggerDisplay({
      descriptors,
      primarySelectDescriptorId: descriptors.find((d) => d.type === "select")?.id ?? null,
      ultrathinkPromptControlled: false,
    }).label,
    dispatched: buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, selections),
  };
}

describe("withFixedReasoningDefault", () => {
  it.each([
    ["one unflagged level", HIGH_ONLY, undefined, false, "High", undefined],
    ["one level, stale stored level", HIGH_ONLY, "medium", false, "High", "high"],
    ["one flagged level", HIGH_ONLY_FLAGGED, undefined, true, "High", undefined],
    ["many unflagged levels", MANY, undefined, true, "Thinking", undefined],
    ["many levels, stored", MANY, "low", true, "Low", "low"],
    ["no reasoning control", NONE, undefined, true, "", undefined],
    ["one-choice service tier", ONE_TIER, undefined, true, "", undefined],
  ])("%s", (_name, capabilities, stored, unchanged, label, dispatchedThinking) => {
    const result = resolve(capabilities, stored);
    expect(result.unchanged).toBe(unchanged);
    expect(result.label).toBe(label);
    expect(result.dispatched?.find(({ id }) => id === "thinking")?.value).toBe(dispatchedThinking);
  });
});
