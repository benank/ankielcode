import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";
import type { ProviderOptionDescriptor } from "./model.ts";

export const REASONING_EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
];
export const SWARM_MIN = 5;
export const SWARM_MAX = 50;
const SWARM_DEFAULT = 10;
const isInstanceId = Schema.is(ProviderInstanceId);
export const SWARM_MODEL = "opencode-go/deepseek-v4.1-flash";

export function parseSwarmCommand(text: string) {
  const match = /^\/swarm(?::(\d{1,2})(?::([^:\s]+):([^:\s]+)(?::([^:\s]+))?)?)?(?=\s|$)/u.exec(
    text,
  );
  if (!match) return null;
  const size = Number(match[1] ?? SWARM_DEFAULT);
  if (size < SWARM_MIN || size > SWARM_MAX) return null;
  const instanceId = match[2];
  if (instanceId && !isInstanceId(instanceId)) return null;
  try {
    const model = match[3] ? decodeURIComponent(match[3]) : SWARM_MODEL;
    const effort = match[4] ? decodeURIComponent(match[4]) : undefined;
    if (!model.trim() || /[\r\n]/u.test(model)) return null;
    return {
      size,
      instanceId: instanceId ? ProviderInstanceId.make(instanceId) : undefined,
      model,
      effort,
      source: match[0],
      prompt: text.slice(match[0].length).trimStart(),
    };
  } catch {
    return null;
  }
}

export function formatSwarmCommand(
  size: number,
  instanceId?: ProviderInstanceId,
  model = SWARM_MODEL,
  effort?: string,
) {
  return (
    "/swarm:" +
    size +
    (instanceId
      ? ":" +
        instanceId +
        ":" +
        encodeURIComponent(model) +
        (effort ? ":" + encodeURIComponent(effort) : "")
      : "")
  );
}

export function swarmReasoning(
  descriptors: readonly ProviderOptionDescriptor[] | undefined,
  effort?: string,
) {
  const descriptor =
    descriptors?.find((d) => d.type === "select" && d.role === "reasoning") ??
    descriptors?.find(
      (d) =>
        d.type === "select" && (REASONING_EFFORT_OPTION_IDS.includes(d.id) || d.id === "thinking"),
    );
  if (descriptor?.type !== "select") return null;
  const choices = descriptor.options.filter(
    (option) => !descriptor.promptInjectedValues?.includes(option.id),
  );
  const choice =
    choices.find((c) => c.id === effort) ??
    choices.find((c) => c.id.toLowerCase() === "high") ??
    choices.find((c) => c.isDefault) ??
    choices.find((c) => c.id === descriptor.currentValue) ??
    choices[0];
  return choice ? { id: descriptor.id, choices, choice } : null;
}
