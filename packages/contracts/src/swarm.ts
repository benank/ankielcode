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

// Code examples and link labels can contain the trigger without representing a request.
const swarmToken =
  /`{3}[\s\S]*?(?:`{3}|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*(?:`|$)|\[[^[\]\n]*\]\([^()\n]*\)|@"[^"\n]*"|(?:^|\s)(\/swarm(?::\d{1,2}(?::[^:\s]+:[^:\s]+?(?::[^:\s]+?)?)?)?|swarm)(?=\s|$|[.,!?;:](?:\s|$))/giu;

function findSwarmToken(text: string) {
  if (!/swarm/iu.test(text)) return null;
  for (const match of text.matchAll(swarmToken)) {
    if (match[1]) return match;
  }
  return null;
}

export function parseSwarmCommand(text: string) {
  const match = findSwarmToken(text);
  const source = match?.[1];
  if (!match || !source) return null;
  const start = match.index + match[0].length - source.length;
  const end = start + source.length;
  const [, count, instanceId, encodedModel, encodedEffort] = source.split(":");
  const size = Number(count ?? SWARM_DEFAULT);
  if (size < SWARM_MIN || size > SWARM_MAX) return null;
  if (instanceId && !isInstanceId(instanceId)) return null;
  try {
    const model = encodedModel ? decodeURIComponent(encodedModel) : SWARM_MODEL;
    const effort = encodedEffort ? decodeURIComponent(encodedEffort) : undefined;
    if (!model.trim() || /[\r\n]/u.test(model)) return null;
    const before = text.slice(0, start);
    const after = text.slice(end);
    return {
      start,
      end,
      size,
      instanceId: instanceId ? ProviderInstanceId.make(instanceId) : undefined,
      model,
      effort,
      source,
      // Keep the verb in sentences like "please swarm this", without exposing model settings.
      prompt:
        before.trim() && /^[^.,!?;:]/u.test(after.trimStart())
          ? before + "swarm" + after
          : (before.replace(/ $/u, "") + after).trim(),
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
