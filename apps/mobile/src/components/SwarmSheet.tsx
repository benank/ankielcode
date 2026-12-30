import {
  parseSwarmCommand,
  formatSwarmCommand,
  SWARM_MIN,
  SWARM_MAX,
  swarmReasoning,
} from "@ankielcode/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import type { ModelOption } from "../lib/modelOptions";
import { Sheet } from "./ui/Sheet";
import { AppText as Text } from "./ui/AppText";
import { ComposerThinkingSlider } from "./ComposerThinkingSlider";

const counts = Array.from({ length: SWARM_MAX - SWARM_MIN + 1 }, (_, index) => ({
  value: String(index + SWARM_MIN),
  label: String(index + SWARM_MIN),
}));
export function SwarmSheet({
  source,
  models,
  onClose,
  onChange,
}: {
  source: string;
  models: readonly ModelOption[];
  onClose: () => void;
  onChange: (source: string) => void;
}) {
  const gt = useGT();
  const [countPreview, setCountPreview] = useState<number | null>(null);
  const [levelPreview, setLevelPreview] = useState<number | null>(null);
  const swarm = parseSwarmCommand(source);
  if (!swarm) return null;
  const { instanceId, model, size, effort } = swarm;
  const options = models.filter((m) => !m.isHidden && !m.isUnavailable);
  const selected = options.find(
    (m) =>
      m.selection.model === model &&
      (instanceId ? m.selection.instanceId === instanceId : m.providerDriver === "opencode"),
  );
  const reasoning = swarmReasoning(selected?.capabilities?.optionDescriptors, effort);
  const index = reasoning?.choices.findIndex((c) => c.id === reasoning.choice.id) ?? 0;
  const countIndex = size - SWARM_MIN;
  return (
    <Sheet title={gt("Swarm {count}", { count: size })} onClose={onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 20, gap: 12 }}
      >
        <Text className="text-foreground">
          {gt("Subagents")} · {(countPreview ?? countIndex) + SWARM_MIN}
        </Text>
        <ComposerThinkingSlider
          label={gt("Subagents")}
          valueLabel={String(size)}
          choices={counts}
          index={countIndex}
          activeIndex={countPreview ?? countIndex}
          disabled={false}
          onPreviewChange={setCountPreview}
          onChange={(i) => onChange(formatSwarmCommand(i + SWARM_MIN, instanceId, model, effort))}
        />
        {selected && reasoning && reasoning.choices.length > 1 && (
          <View>
            <Text className="text-foreground">
              {gt("Reasoning")} · {reasoning.choices[levelPreview ?? index]?.label}
            </Text>
            <ComposerThinkingSlider
              label={gt("Reasoning")}
              valueLabel={reasoning.choice.label}
              choices={reasoning.choices.map((c) => ({ label: c.label, value: c.id }))}
              index={index}
              activeIndex={levelPreview ?? index}
              disabled={false}
              onPreviewChange={setLevelPreview}
              onChange={(i) =>
                onChange(
                  formatSwarmCommand(
                    size,
                    selected.selection.instanceId,
                    model,
                    reasoning.choices[i]?.id,
                  ),
                )
              }
            />
          </View>
        )}
        <Pressable accessibilityRole="button" onPress={() => onChange("")} className="py-2">
          <Text className="text-destructive">{gt("Remove swarm")}</Text>
        </Pressable>
        <Text className="text-sm text-foreground-muted">
          {gt("Swarm model")} · {selected?.label ?? model}
        </Text>
        {options.map((option) => (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: option === selected }}
            key={option.key}
            className="py-2"
            onPress={() =>
              onChange(
                formatSwarmCommand(size, option.selection.instanceId, option.selection.model),
              )
            }
          >
            <Text className="text-foreground">
              {option === selected ? "✓ " : ""}
              {option.label} · {option.providerLabel}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </Sheet>
  );
}
